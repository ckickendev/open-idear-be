// =============================================================================
//  AI EXECUTION — DEPRECATED GLOBAL PROACTIVE RATE LIMITER (NON-BLOCKING)
//  ai/execution/rateLimiter.ts
//
//  Replaced in Sprint 1 WP3.3 by per-user workload-based rate limiting in
//  `middlewares/aiRateLimit.middleware.js`.
//
//  Kept as a non-blocking compatibility export so legacy imports cannot
//  trigger the old global 5 RPM `while (true)` blocking sleep loop.
// =============================================================================

export class ProactiveRateLimiter {
  /**
   * Non-blocking no-op. Per-user workload rate limiting is now enforced at the
   * authenticated HTTP middleware boundary (`middlewares/aiRateLimit.middleware.js`).
   */
  async throttle(): Promise<void> {
    return;
  }
}

export const proactiveRateLimiter = new ProactiveRateLimiter();
