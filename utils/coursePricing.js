/** What a student pays for a course. Never negative, so one course cannot offset another. */
function getEffectivePrice(course) {
  const price = Number(course.price) || 0;
  if (price <= 0) return 0;
  const discountPrice = Number(course.discountPrice) || 0;
  return discountPrice > 0 ? discountPrice : price;
}

/**
 * Demo payments complete without money changing hands. They are a local testing
 * aid: off by default, and always off in production.
 */
function isDemoPaymentAllowed() {
  return process.env.NODE_ENV !== "production" && process.env.ALLOW_DEMO_PAYMENT === "true";
}

module.exports = { getEffectivePrice, isDemoPaymentAllowed };
