const express = require("express");
const { Controller } = require("../core");
const { paymentService } = require("../services");
const asyncHandler = require("../utils/asyncHandler");
const { formatSafeError } = require("../utils/sanitizeError");
const { AuthMiddleware } = require("../middlewares/auth.middleware");

class PaymentController extends Controller {
    _rootPath = "";
    _router = express.Router();

    constructor() {
        super();
        this.initController();
    }

    createCheckout = asyncHandler(async (req, res) => {
        const { _id } = req.userInfo;
        const { gateway } = req.body; // "demo" | "payos"
        const payment = await paymentService.createCheckout(_id, gateway || "demo");
        res.status(201).json({ status: "success", data: payment });
    });

    processDemoPayment = asyncHandler(async (req, res) => {
        const { _id } = req.userInfo;
        const { paymentId } = req.body;
        if (!paymentId) {
            return res.status(400).json({ status: "error", error: "paymentId is required" });
        }
        const result = await paymentService.processDemoPayment(paymentId, _id);
        res.status(200).json({ status: "success", data: result });
    });

    /**
     * payOS webhook endpoint — NO auth middleware (authenticated via HMAC checksum).
     * Returns:
     *   - 200 OK for processed or already-processed idempotent deliveries (and ignored unknown orderCodes)
     *   - 400 Bad Request for invalid signatures / malformed payloads
     *   - 503 Service Unavailable on transient DB/server errors so payOS retries safely across failover
     */
    payosWebhook = async (req, res) => {
        try {
            const result = await paymentService.processPayosWebhook(req.body);
            return res.status(200).json({ success: true, data: result });
        } catch (error) {
            console.error(`[payOS Webhook] Error: ${formatSafeError(error)}`);
            const status = error?.status || error?.statusCode || 500;
            if (status === 400) {
                return res.status(400).json({ success: false, error: "Invalid webhook signature or payload" });
            }
            if (status === 404) {
                // Unknown orderCode (e.g. non-production test order) — acknowledge to prevent infinite retries
                return res.status(200).json({ success: false, ignored: true, error: error.message });
            }
            if (status < 500) {
                return res.status(200).json({ success: false, error: error.message });
            }
            // Transient infrastructure / database error: signal payOS to retry delivery
            return res.status(503).json({
                success: false,
                retryable: true,
                error: "Temporary webhook processing failure",
            });
        }
    };

    /**
     * Check payment status by payOS orderCode (used by frontend after redirect)
     */
    getPaymentStatus = asyncHandler(async (req, res) => {
        const { _id } = req.userInfo;
        const { orderCode } = req.params;
        const payment = await paymentService.getPaymentByOrderCode(orderCode, _id);
        res.status(200).json({ status: "success", data: payment });
    });

    initController = () => {
        this._router.post("/checkout/create", AuthMiddleware, this.createCheckout);
        this._router.post("/payment/demo-success", AuthMiddleware, this.processDemoPayment);
        this._router.post("/payment/payos-webhook", this.payosWebhook);
        this._router.get("/payment/status/:orderCode", AuthMiddleware, this.getPaymentStatus);
    };
}

module.exports = PaymentController;

