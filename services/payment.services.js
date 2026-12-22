const { default: mongoose } = require("mongoose");
const { Service } = require("../core");
const { NotFoundException, BadRequestException, ForbiddenException, ServerException } = require("../exceptions");
const { Payment, User, Course, Enrollment } = require("../models");
const { getPayOS } = require("../utils/payos.init");
const { getEffectivePrice, isDemoPaymentAllowed } = require("../utils/coursePricing");

class PaymentService extends Service {

    /**
     * Generate a unique numeric order code for payOS (required to be a positive integer).
     * Verifies non-collision in shared MongoDB across concurrent primary/backup instances.
     */
    async _generateUniqueOrderCode() {
        for (let attempt = 0; attempt < 5; attempt++) {
            const code = this._generateOrderCode();
            const exists = await Payment.findOne({ payosOrderCode: code }).select("_id").lean();
            if (!exists) {
                return code;
            }
        }
        throw new ServerException("Unable to allocate unique payOS order code; please retry.");
    }

    _generateOrderCode() {
        // payOS requires orderCode to be a positive integer, max 9007199254740991
        // Use last 6 digits of timestamp + 4 random digits = 10-digit number
        const timestamp = Date.now() % 1000000;
        const random = Math.floor(1000 + Math.random() * 9000);
        return Number(`${timestamp}${random}`);
    }

    /**
     * Get valid courses from user's cart (filters already-enrolled courses)
     */
    async _getValidCartCourses(userId) {
        const user = await User.findById(userId)
            .select("cart enrolledCourses")
            .populate({
                path: "cart",
                match: { del_flag: 0 },
                select: "title price discountPrice slug",
                populate: { path: "thumbnail", select: "url" },
            });

        if (!user) throw new NotFoundException("User not found");
        if (!user.cart || user.cart.length === 0) {
            throw new BadRequestException("Your cart is empty");
        }

        // Filter out any courses the user is already enrolled in
        const validCourses = user.cart.filter(
            (course) => !user.enrolledCourses.some(
                (enrolledId) => enrolledId.toString() === course._id.toString()
            )
        );

        if (validCourses.length === 0) {
            throw new BadRequestException("All courses in your cart are already enrolled");
        }

        return validCourses;
    }

    /**
     * Calculate total amount from courses
     */
    _calculateAmount(courses) {
        return courses.reduce((total, course) => total + getEffectivePrice(course), 0);
    }

    /**
     * Demo checkout skips real payment, so it may only complete orders that cost
     * nothing (or any order when demo payments are enabled for local testing).
     */
    _assertDemoAllowed(amount) {
        if (amount !== 0 && !isDemoPaymentAllowed()) {
            throw new ForbiddenException("Demo payment is not available. Please choose another payment method.");
        }
    }

    /**
     * Create a pending payment — routes to demo or payOS based on gateway param
     */
    async createCheckout(userId, gateway = "demo") {
        const validCourses = await this._getValidCartCourses(userId);
        const amount = this._calculateAmount(validCourses);

        if (gateway === "payos") {
            return this._createPayosCheckout(userId, validCourses, amount);
        }

        // Default: free orders, or demo payment where it is enabled
        this._assertDemoAllowed(amount);
        return this._createDemoCheckout(userId, validCourses, amount);
    }

    /**
     * Create a demo checkout (existing logic, unchanged)
     */
    async _createDemoCheckout(userId, validCourses, amount) {
        const payment = await Payment.create({
            _id: new mongoose.Types.ObjectId(),
            user: userId,
            courses: validCourses.map((c) => c._id),
            amount,
            currency: "VND",
            status: "pending",
            paymentMethod: "demo",
            paymentGateway: "demo",
        });

        const populatedPayment = await Payment.findById(payment._id)
            .populate({
                path: "courses",
                select: "title slug price discountPrice",
                populate: { path: "thumbnail", select: "url" },
            });

        return populatedPayment;
    }

    /**
     * Create a payOS checkout — generates a payment link for bank transfer
     */
    async _createPayosCheckout(userId, validCourses, amount) {
        const payos = getPayOS();
        if (!payos) {
            throw new ServerException("payOS is not configured. Please set PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY in .env");
        }

        // payOS requires amount >= 2000 VND
        if (amount < 2000) {
            throw new BadRequestException("Số tiền thanh toán tối thiểu là 2,000 VND");
        }

        const orderCode = await this._generateUniqueOrderCode();

        // Build items list for payOS
        const items = validCourses.map((course) => ({
            name: course.title.substring(0, 256), // payOS max 256 chars
            quantity: 1,
            price: getEffectivePrice(course),
        }));

        // Description: max 25 characters for payOS
        const description = `OI ${orderCode}`;

        const frontendUrl = process.env.ROOT_FRONTEND || "http://localhost:3000";

        // Create payment link via payOS SDK
        const payosResponse = await payos.createPaymentLink({
            orderCode,
            amount,
            description,
            items,
            returnUrl: `${frontendUrl}/checkout?status=success&orderCode=${orderCode}`,
            cancelUrl: `${frontendUrl}/checkout?status=cancel&orderCode=${orderCode}`,
        });

        // Save payment record
        const payment = await Payment.create({
            _id: new mongoose.Types.ObjectId(),
            user: userId,
            courses: validCourses.map((c) => c._id),
            amount,
            currency: "VND",
            status: "pending",
            paymentMethod: "bank_transfer",
            paymentGateway: "payos",
            payosOrderCode: orderCode,
            payosPaymentLinkId: payosResponse.paymentLinkId || null,
            checkoutUrl: payosResponse.checkoutUrl,
        });

        const populatedPayment = await Payment.findById(payment._id)
            .populate({
                path: "courses",
                select: "title slug price discountPrice",
                populate: { path: "thumbnail", select: "url" },
            });

        return {
            ...populatedPayment.toObject(),
            checkoutUrl: payosResponse.checkoutUrl,
        };
    }

    /**
     * Process enrollment atomically (shared between demo and payOS flows).
     * Uses atomic Compare-And-Swap on Payment status ("pending" -> "paid") inside a
     * MongoDB transaction so concurrent webhooks across Home Server & Render can never
     * double-complete an order or double-increment course studentsCount.
     */
    async _processEnrollments(paymentId, userId, courseIds, transactionMeta = {}, options = {}) {
        const { idempotentOnPaid = false } = options;
        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            // 1. Atomically claim payment transition ("pending" -> "paid")
            const claimedPayment = await Payment.findOneAndUpdate(
                { _id: paymentId, status: "pending" },
                {
                    $set: {
                        status: "paid",
                        paidAt: new Date(),
                        transactionId: transactionMeta.transactionId || `TXN_${Date.now()}`,
                        gatewayResponse: transactionMeta.gatewayResponse || null,
                    },
                },
                { session, returnDocument: "after" }
            );

            if (!claimedPayment) {
                const existingPayment = await Payment.findById(paymentId).session(session);
                await session.abortTransaction();
                session.endSession();

                if (!existingPayment) {
                    throw new NotFoundException("Payment not found");
                }
                if (existingPayment.status === "paid" && idempotentOnPaid) {
                    return {
                        success: true,
                        alreadyProcessed: true,
                        paymentId: existingPayment._id,
                        status: "paid",
                    };
                }
                throw new BadRequestException(`Payment is already ${existingPayment.status}`);
            }

            // 2. Create enrollments for each course (track newly created enrollments to avoid double-counting students)
            const newlyEnrolledCourseIds = [];
            for (const courseId of courseIds) {
                const existing = await Enrollment.findOne({
                    user: userId,
                    course: courseId,
                }).session(session);

                if (!existing) {
                    await Enrollment.create(
                        [
                            {
                                _id: new mongoose.Types.ObjectId(),
                                user: userId,
                                course: courseId,
                                enrolledAt: new Date(),
                                paymentId: claimedPayment._id,
                                progress: 0,
                                completedLessons: [],
                                status: "active",
                            },
                        ],
                        { session }
                    );
                    newlyEnrolledCourseIds.push(courseId);
                }
            }

            // 3. Add courses to user's enrolledCourses and purchasedCourses
            await User.findByIdAndUpdate(
                userId,
                {
                    $addToSet: {
                        enrolledCourses: { $each: courseIds },
                        purchasedCourses: { $each: courseIds },
                    },
                },
                { session }
            );

            // 4. Increment studentsCount ONLY for newly created enrollments; always ensure enrolledUsers membership
            const newlySet = new Set(newlyEnrolledCourseIds.map((id) => id.toString()));
            const courseUpdatePromises = courseIds.map((courseId) => {
                const isNew = newlySet.has(courseId.toString());
                const updateDoc = isNew
                    ? { $inc: { studentsCount: 1 }, $addToSet: { enrolledUsers: userId } }
                    : { $addToSet: { enrolledUsers: userId } };
                return Course.findByIdAndUpdate(courseId, updateDoc, { session });
            });
            await Promise.all(courseUpdatePromises);

            // 5. Remove purchased courses from cart
            await User.findByIdAndUpdate(
                userId,
                { $pullAll: { cart: courseIds } },
                { session }
            );

            await session.commitTransaction();
            session.endSession();

            // Return populated payment
            const result = await Payment.findById(claimedPayment._id).populate({
                path: "courses",
                select: "title slug price discountPrice",
                populate: { path: "thumbnail", select: "url" },
            });

            return result;
        } catch (error) {
            try {
                if (session.inTransaction && session.inTransaction()) {
                    await session.abortTransaction();
                }
            } catch {}
            session.endSession();

            // Handle concurrent replica-set WriteConflict or Enrollment E11000 unique race across two instances
            const isConcurrencyConflict =
                error?.code === 11000 ||
                error?.code === 112 ||
                (typeof error?.hasErrorLabel === "function" &&
                    error.hasErrorLabel("TransientTransactionError")) ||
                /WriteConflict|E11000/i.test(error?.message || "");

            if (idempotentOnPaid && isConcurrencyConflict) {
                const settled = await Payment.findById(paymentId);
                if (settled && settled.status === "paid") {
                    return {
                        success: true,
                        alreadyProcessed: true,
                        paymentId: settled._id,
                        status: "paid",
                    };
                }
            }

            if (error.status) throw error;
            throw new ServerException(`Payment processing failed: ${error.message}`);
        }
    }

    /**
     * Process a demo payment (wraps shared enrollment logic)
     */
    async processDemoPayment(paymentId, userId) {
        const payment = await Payment.findById(paymentId);
        if (!payment) throw new NotFoundException("Payment not found");
        if (payment.user.toString() !== userId.toString()) {
            throw new BadRequestException("Payment does not belong to this user");
        }
        // Otherwise a pending bank transfer could be completed here without paying
        if (payment.paymentGateway !== "demo") {
            throw new BadRequestException("This payment must be completed with its own payment method");
        }
        this._assertDemoAllowed(payment.amount);

        return this._processEnrollments(paymentId, userId, payment.courses, {
            transactionId: `DEMO_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
            gatewayResponse: { method: "demo", simulatedAt: new Date() },
        });
    }

    /**
     * Process payOS webhook — called when payOS confirms a payment
     */
    async processPayosWebhook(webhookBody) {
        const payos = getPayOS();
        if (!payos) {
            throw new ServerException("payOS is not configured");
        }

        // Verify webhook signature
        let webhookData;
        try {
            webhookData = payos.verifyPaymentWebhookData(webhookBody);
        } catch (err) {
            console.error("[payOS Webhook] Signature verification failed:", err.message);
            throw new BadRequestException("Invalid webhook signature");
        }

        // payOS test webhook (orderCode === 123) — just return OK
        if (webhookData.orderCode === 123) {
            console.log("[payOS Webhook] Test webhook received, ignoring");
            return { success: true, test: true };
        }

        const orderCode = webhookData.orderCode;

        // Find payment by orderCode
        const payment = await Payment.findOne({ payosOrderCode: orderCode });
        if (!payment) {
            console.error(`[payOS Webhook] Payment not found for orderCode: ${orderCode}`);
            throw new NotFoundException(`Payment not found for orderCode: ${orderCode}`);
        }

        // Already processed — idempotent response
        if (payment.status === "paid") {
            console.log(`[payOS Webhook] Payment ${payment._id} already paid, skipping`);
            return { success: true, alreadyProcessed: true };
        }

        // Only process if payment code indicates success
        if (webhookData.code === "00") {
            return this._processEnrollments(
                payment._id,
                payment.user,
                payment.courses,
                {
                    transactionId: webhookData.reference || `PAYOS_${orderCode}`,
                    gatewayResponse: webhookData,
                },
                { idempotentOnPaid: true }
            );
        } else {
            // Payment failed or cancelled — use atomic CAS on status="pending" so out-of-order
            // failure webhooks can NEVER overwrite a payment already marked "paid" on another instance
            const updatedFailed = await Payment.findOneAndUpdate(
                { _id: payment._id, status: "pending" },
                { $set: { status: "failed", gatewayResponse: webhookData } },
                { returnDocument: "after" }
            );
            if (!updatedFailed) {
                const current = await Payment.findById(payment._id);
                console.log(
                    `[payOS Webhook] Ignored non-00 webhook (${webhookData.code}) for non-pending payment ${payment._id} (current status: ${current?.status}).`
                );
                return {
                    success: current?.status === "paid",
                    alreadyProcessed: true,
                    status: current?.status || payment.status,
                };
            }
            console.log(`[payOS Webhook] Payment ${payment._id} marked as failed. Code: ${webhookData.code}`);
            return { success: false, status: "failed" };
        }
    }

    /**
     * Get payment status by payOS orderCode (for return URL verification)
     */
    async getPaymentByOrderCode(orderCode, userId) {
        const payment = await Payment.findOne({
            payosOrderCode: Number(orderCode),
            user: userId,
        }).populate({
            path: "courses",
            select: "title slug price discountPrice",
            populate: { path: "thumbnail", select: "url" },
        });

        if (!payment) throw new NotFoundException("Payment not found");
        return payment;
    }
}

module.exports = new PaymentService();

