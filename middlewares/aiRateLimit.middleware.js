// =============================================================================
//  PER-USER WORKLOAD AI RATE LIMITER
//  middlewares/aiRateLimit.middleware.js
//
//  Replaces the legacy global blocking 5 RPM ProactiveRateLimiter with
//  non-blocking, per-user, workload-based sliding-window rate limiting.
//
//  Design Decisions:
//  - Identity for protected routes comes strictly from verified `req.userInfo._id`
//    (never req.body, req.query, or arbitrary headers).
//  - Workload buckets are keyed by workload category (not URL path), so equivalent
//    route aliases share one allowance and cannot bypass limits.
//  - Non-blocking: rejects immediately with HTTP 429 + Retry-After header.
//  - Pluggable store interface (`consume`, `reset`) with an in-memory default
//    (single-process only; see SPRINT_1_WP3_RATE_LIMIT_REPORT.md for multi-process
//    and restart limitations).
// =============================================================================

function parsePositiveInt(envVal, fallback) {
  const parsed = parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Centralized, env-configurable workload rate-limit defaults.
 * - ai_text:           20 req / 1 min  per authenticated user
 * - ai_content_studio: 15 req / 1 min  per authenticated user
 * - ai_image_gen:      20 req / 10 min per authenticated user (matches existing ImageGenerationService quota)
 * - ai_public_anon:    15 req / 1 min  per IP for intentionally public learner endpoints
 */
const AI_WORKLOAD_LIMITS = {
  ai_text: {
    workload: "ai_text",
    windowMs: parsePositiveInt(process.env.AI_RATE_LIMIT_TEXT_WINDOW_MS, 60 * 1000),
    max: parsePositiveInt(process.env.AI_RATE_LIMIT_TEXT_MAX, 20),
    allowAnonymous: false,
  },
  ai_content_studio: {
    workload: "ai_content_studio",
    windowMs: parsePositiveInt(process.env.AI_RATE_LIMIT_CONTENT_STUDIO_WINDOW_MS, 60 * 1000),
    max: parsePositiveInt(process.env.AI_RATE_LIMIT_CONTENT_STUDIO_MAX, 15),
    allowAnonymous: false,
  },
  ai_image_gen: {
    workload: "ai_image_gen",
    windowMs: parsePositiveInt(process.env.AI_RATE_LIMIT_IMAGE_GEN_WINDOW_MS, 10 * 60 * 1000),
    max: parsePositiveInt(process.env.AI_RATE_LIMIT_IMAGE_GEN_MAX, 20),
    allowAnonymous: false,
  },
  ai_public_anon: {
    workload: "ai_public_anon",
    windowMs: parsePositiveInt(process.env.AI_RATE_LIMIT_PUBLIC_ANON_WINDOW_MS, 60 * 1000),
    max: parsePositiveInt(process.env.AI_RATE_LIMIT_PUBLIC_ANON_MAX, 15),
    allowAnonymous: true,
  },
};

const MAX_RATE_LIMIT_BUCKETS = parsePositiveInt(
  process.env.AI_RATE_LIMIT_MAX_BUCKETS,
  5000
);

/**
 * In-memory sliding-window store implementing the minimal RateLimitStore interface:
 *   consume(key, windowMs, max, now?) -> { allowed, limit, remaining, resetAtMs, retryAfterSeconds }
 *   reset(key?) -> void
 *
 * Security & Memory Guarantees (WP5.4):
 * - Stores `{ timestamps, windowMs }` per bucket so expired buckets are pruned using
 *   their own `windowMs` (e.g., 10-min `ai_image_gen` buckets are never prematurely
 *   expired by 1-min `ai_text` requests).
 * - NEVER evicts an active (unexpired) bucket — preventing quota-reset bypass via
 *   high-cardinality key flooding.
 * - If all `maxBuckets` slots are occupied by active unexpired buckets and a new
 *   unseen key arrives, fails closed (`allowed: false`, HTTP 429 + `Retry-After`)
 *   until the earliest active bucket expires.
 */
class InMemorySlidingWindowStore {
  constructor(options = {}) {
    this.buckets = new Map();
    this.maxBuckets =
      typeof options.maxBuckets === "number" && options.maxBuckets > 0
        ? Math.floor(options.maxBuckets)
        : MAX_RATE_LIMIT_BUCKETS;
  }

  _pruneExpired(now) {
    let earliestResetAtMs = Infinity;
    for (const [k, entry] of this.buckets.entries()) {
      const ts = entry.timestamps;
      const entryWindow = entry.windowMs;
      if (!ts.length || ts[ts.length - 1] <= now - entryWindow) {
        this.buckets.delete(k);
      } else {
        const resetAt = ts[0] + entryWindow;
        if (resetAt < earliestResetAtMs) {
          earliestResetAtMs = resetAt;
        }
      }
    }
    return earliestResetAtMs;
  }

  consume(key, windowMs, max, now = Date.now()) {
    const cutoff = now - windowMs;
    const existing = this.buckets.get(key);

    if (!existing && this.buckets.size >= this.maxBuckets) {
      const earliestResetAtMs = this._pruneExpired(now);
      if (this.buckets.size >= this.maxBuckets) {
        // Fail closed: never evict an active user's quota bucket
        const resetAtMs = Number.isFinite(earliestResetAtMs)
          ? earliestResetAtMs
          : now + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
        return {
          allowed: false,
          limit: max,
          remaining: 0,
          resetAtMs,
          retryAfterSeconds,
          capacityExhausted: true,
        };
      }
    }

    let timestamps = existing ? existing.timestamps : [];
    if (timestamps.length > 0) {
      // Prune expired timestamps
      let firstValidIdx = 0;
      while (firstValidIdx < timestamps.length && timestamps[firstValidIdx] <= cutoff) {
        firstValidIdx++;
      }
      if (firstValidIdx > 0) {
        timestamps = timestamps.slice(firstValidIdx);
      }
    }

    if (timestamps.length >= max) {
      this.buckets.set(key, { timestamps, windowMs });
      const oldest = timestamps[0];
      const resetAtMs = oldest + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      return {
        allowed: false,
        limit: max,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds,
      };
    }

    timestamps.push(now);
    this.buckets.set(key, { timestamps, windowMs });

    const oldest = timestamps[0];
    const resetAtMs = oldest + windowMs;
    return {
      allowed: true,
      limit: max,
      remaining: Math.max(0, max - timestamps.length),
      resetAtMs,
      retryAfterSeconds: 0,
    };
  }

  reset(key) {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }
}

const defaultRateLimitStore = new InMemorySlidingWindowStore();

function extractClientIp(req) {
  const raw = req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress || "unknown";
  return String(raw).trim() || "unknown";
}

/**
 * Factory for workload-based per-user AI rate-limiting Express middleware.
 * Must always be mounted AFTER AuthMiddleware (or OptionalAuthMiddleware for public routes).
 */
function createAIWorkloadRateLimiter(workloadOrConfig, options = {}) {
  const baseConfig =
    typeof workloadOrConfig === "string"
      ? AI_WORKLOAD_LIMITS[workloadOrConfig]
      : workloadOrConfig;

  if (!baseConfig || !baseConfig.workload) {
    throw new Error(`Unknown AI rate-limit workload: "${String(workloadOrConfig)}"`);
  }

  const workload = baseConfig.workload;
  const windowMs = options.windowMs ?? baseConfig.windowMs;
  const max = options.max ?? baseConfig.max;
  const allowAnonymous = options.allowAnonymous ?? Boolean(baseConfig.allowAnonymous);
  const store = options.store ?? defaultRateLimitStore;

  return function aiWorkloadRateLimiter(req, res, next) {
    const authenticatedUserId = req?.userInfo?._id ? String(req.userInfo._id) : null;

    let bucketKey;
    if (authenticatedUserId) {
      bucketKey = `${workload}:user:${authenticatedUserId}`;
    } else if (allowAnonymous) {
      bucketKey = `${workload}:anon:${extractClientIp(req)}`;
    } else {
      return res.status(401).json({
        status: "error",
        code: "UNAUTHORIZED",
        error: "Authentication required",
      });
    }

    const result = store.consume(bucketKey, windowMs, max);

    res.setHeader("X-RateLimit-Limit", String(result.limit));
    res.setHeader("X-RateLimit-Remaining", String(result.remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(result.resetAtMs / 1000)));

    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
      return res.status(429).json({
        status: "error",
        code: "RATE_LIMIT_EXCEEDED",
        error: "Too many AI requests for this workload. Please try again shortly.",
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }

    return next();
  };
}

// Pre-built shared workload middlewares
const aiTextLimiter = createAIWorkloadRateLimiter("ai_text");
const aiContentStudioLimiter = createAIWorkloadRateLimiter("ai_content_studio");
const aiImageGenLimiter = createAIWorkloadRateLimiter("ai_image_gen");
const aiPublicAnonLimiter = createAIWorkloadRateLimiter("ai_public_anon");

module.exports = {
  AI_WORKLOAD_LIMITS,
  InMemorySlidingWindowStore,
  defaultRateLimitStore,
  createAIWorkloadRateLimiter,
  aiTextLimiter,
  aiContentStudioLimiter,
  aiImageGenLimiter,
  aiPublicAnonLimiter,
};
