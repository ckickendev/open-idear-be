// =============================================================================
//  AI CONCURRENCY LIMITER
//  ai/execution/concurrencyLimiter.ts
//
//  Bounded in-process concurrency governance for AI provider executions.
//  Enforces:
//   1. Global active execution cap (per Node.js process)
//   2. Per-user active execution cap (prevents one user from monopolizing slots)
//   3. Workload-specific global & per-user caps (ai_text, ai_stream, ai_image_gen, ai_background)
//
//  Design Decisions:
//  - Non-blocking immediate rejection (HTTP 429 + Retry-After) when capacity is
//    exhausted — zero unbounded wait queues, zero while(true) polling loops.
//  - Checks AbortSignal before acquiring so already-cancelled requests never
//    consume a slot.
//  - Atomic check-then-increment within single-threaded JS event loop.
//  - Idempotent permit.release() with Map pruning so counters can never leak
//    or become negative.
//  - In-memory per-process only (no Redis). Multi-process deployments enforce
//    limits independently per Node.js process.
// =============================================================================

import { AIError } from "../provider/types";

export type AIConcurrencyWorkload =
  | "ai_text"
  | "ai_stream"
  | "ai_image_gen"
  | "ai_background";

export interface WorkloadConcurrencyConfig {
  readonly maxGlobal: number;
  readonly maxPerUser: number;
}

export interface AIConcurrencyConfig {
  readonly maxGlobal: number;
  readonly maxPerUser: number;
  readonly retryAfterSeconds: number;
  readonly workloads: Readonly<Record<AIConcurrencyWorkload, WorkloadConcurrencyConfig>>;
}

export interface AcquirePermitParams {
  readonly userId?: string | undefined;
  readonly workload?: AIConcurrencyWorkload | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ConcurrencyPermit {
  readonly id: string;
  readonly workload: AIConcurrencyWorkload;
  readonly userId?: string;
  readonly acquiredAt: number;
  readonly isReleased: () => boolean;
  release(): void;
}

export interface ConcurrencySnapshot {
  readonly globalActive: number;
  readonly byWorkload: Record<string, number>;
  readonly byUser: Record<string, number>;
  readonly byUserWorkload: Record<string, number>;
}

function parsePositiveInt(envVal: string | undefined, fallback: number): number {
  if (!envVal) return fallback;
  const parsed = parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Conservative, env-configurable operational defaults (not product-approved quotas).
 */
export function buildDefaultConcurrencyConfig(): AIConcurrencyConfig {
  return {
    maxGlobal: parsePositiveInt(process.env.AI_CONCURRENCY_GLOBAL_MAX, 15),
    maxPerUser: parsePositiveInt(process.env.AI_CONCURRENCY_USER_MAX, 3),
    retryAfterSeconds: parsePositiveInt(process.env.AI_CONCURRENCY_RETRY_AFTER_SECONDS, 5),
    workloads: {
      ai_text: {
        maxGlobal: parsePositiveInt(process.env.AI_CONCURRENCY_TEXT_MAX, 12),
        maxPerUser: parsePositiveInt(process.env.AI_CONCURRENCY_TEXT_USER_MAX, 3),
      },
      ai_stream: {
        maxGlobal: parsePositiveInt(process.env.AI_CONCURRENCY_STREAM_MAX, 6),
        maxPerUser: parsePositiveInt(process.env.AI_CONCURRENCY_STREAM_USER_MAX, 2),
      },
      ai_image_gen: {
        maxGlobal: parsePositiveInt(process.env.AI_CONCURRENCY_IMAGE_GEN_MAX, 4),
        maxPerUser: parsePositiveInt(process.env.AI_CONCURRENCY_IMAGE_GEN_USER_MAX, 2),
      },
      ai_background: {
        maxGlobal: parsePositiveInt(process.env.AI_CONCURRENCY_BACKGROUND_MAX, 2),
        maxPerUser: parsePositiveInt(process.env.AI_CONCURRENCY_BACKGROUND_USER_MAX, 2),
      },
    },
  };
}

/**
 * Structured error thrown when concurrency capacity is exhausted.
 * Carries HTTP 429 status, stable error code, and Retry-After seconds.
 */
export class ConcurrencyLimitError extends Error {
  override readonly name = "ConcurrencyLimitError";
  readonly status = 429;
  readonly code = "CONCURRENCY_LIMIT_EXCEEDED";
  readonly retryable = false;

  constructor(
    message: string,
    public readonly scope: "global" | "user" | "workload" | "workload_user",
    public readonly retryAfterSeconds: number = 5
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function incrementMapCounter<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrementMapCounter<K>(map: Map<K, number>, key: K): void {
  const next = Math.max(0, (map.get(key) ?? 0) - 1);
  if (next === 0) {
    map.delete(key);
  } else {
    map.set(key, next);
  }
}

export class AIConcurrencyLimiter {
  private readonly config: AIConcurrencyConfig;
  private globalActive = 0;
  private readonly workloadActive = new Map<AIConcurrencyWorkload, number>();
  private readonly userActive = new Map<string, number>();
  private readonly userWorkloadActive = new Map<string, number>();
  private permitCounter = 0;

  constructor(config?: Partial<AIConcurrencyConfig>) {
    const defaults = buildDefaultConcurrencyConfig();
    this.config = {
      maxGlobal: config?.maxGlobal ?? defaults.maxGlobal,
      maxPerUser: config?.maxPerUser ?? defaults.maxPerUser,
      retryAfterSeconds: config?.retryAfterSeconds ?? defaults.retryAfterSeconds,
      workloads: {
        ...defaults.workloads,
        ...(config?.workloads || {}),
      },
    };
  }

  /**
   * Returns a read-only view of the active limiter configuration.
   */
  getConfig(): AIConcurrencyConfig {
    return this.config;
  }

  /**
   * Atomically validates AbortSignal and all applicable caps, then acquires a permit.
   * Throws immediately without mutating any counters when cancelled or exhausted.
   */
  acquire(params: AcquirePermitParams = {}): ConcurrencyPermit {
    if (params.signal?.aborted) {
      throw new AIError("Request was cancelled before acquiring concurrency permit.", "cancelled", false, params.signal.reason);
    }

    const workload: AIConcurrencyWorkload = params.workload ?? "ai_text";
    const userId = params.userId ? String(params.userId).trim() || undefined : undefined;
    const workloadCfg = this.config.workloads[workload];
    const userWorkloadKey = userId ? `${workload}:${userId}` : undefined;

    // 1. Check global cap
    if (this.globalActive >= this.config.maxGlobal) {
      this.logRejection("global", workload);
      throw new ConcurrencyLimitError(
        "AI service is currently at maximum concurrent capacity. Please try again shortly.",
        "global",
        this.config.retryAfterSeconds
      );
    }

    // 2. Check workload global cap
    const currentWorkload = this.workloadActive.get(workload) ?? 0;
    if (workloadCfg && currentWorkload >= workloadCfg.maxGlobal) {
      this.logRejection("workload", workload);
      throw new ConcurrencyLimitError(
        "AI workload is currently at maximum concurrent capacity. Please try again shortly.",
        "workload",
        this.config.retryAfterSeconds
      );
    }

    // 3. Check per-user caps (overall and workload-specific)
    if (userId && userWorkloadKey) {
      const currentUser = this.userActive.get(userId) ?? 0;
      if (currentUser >= this.config.maxPerUser) {
        this.logRejection("user", workload);
        throw new ConcurrencyLimitError(
          "Too many concurrent AI requests in progress for your account. Please wait for an active request to complete.",
          "user",
          this.config.retryAfterSeconds
        );
      }

      const currentUserWorkload = this.userWorkloadActive.get(userWorkloadKey) ?? 0;
      if (workloadCfg && currentUserWorkload >= workloadCfg.maxPerUser) {
        this.logRejection("workload_user", workload);
        throw new ConcurrencyLimitError(
          "Too many concurrent AI requests in progress for this workload. Please wait for an active request to complete.",
          "workload_user",
          this.config.retryAfterSeconds
        );
      }
    }

    // All checks passed — atomically increment counters
    this.globalActive++;
    incrementMapCounter(this.workloadActive, workload);
    if (userId && userWorkloadKey) {
      incrementMapCounter(this.userActive, userId);
      incrementMapCounter(this.userWorkloadActive, userWorkloadKey);
    }

    let released = false;
    const permitId = `permit_${++this.permitCounter}`;
    const acquiredAt = Date.now();

    const release = () => {
      if (released) return; // strictly idempotent
      released = true;

      this.globalActive = Math.max(0, this.globalActive - 1);
      decrementMapCounter(this.workloadActive, workload);

      if (userId && userWorkloadKey) {
        decrementMapCounter(this.userActive, userId);
        decrementMapCounter(this.userWorkloadActive, userWorkloadKey);
      }
    };

    return {
      id: permitId,
      workload,
      ...(userId ? { userId } : {}),
      acquiredAt,
      isReleased: () => released,
      release,
    };
  }

  /**
   * Executes `fn` while holding a concurrency permit and guarantees release in `finally`.
   */
  async runWithPermit<T>(
    params: AcquirePermitParams,
    fn: (permit: ConcurrencyPermit) => Promise<T>
  ): Promise<T> {
    const permit = this.acquire(params);
    try {
      return await fn(permit);
    } finally {
      permit.release();
    }
  }

  /**
   * Returns current active counts (for observability and deterministic tests).
   */
  getSnapshot(): ConcurrencySnapshot {
    return {
      globalActive: this.globalActive,
      byWorkload: Object.fromEntries(this.workloadActive.entries()),
      byUser: Object.fromEntries(this.userActive.entries()),
      byUserWorkload: Object.fromEntries(this.userWorkloadActive.entries()),
    };
  }

  /**
   * Resets all counters (for test isolation only).
   */
  reset(): void {
    this.globalActive = 0;
    this.workloadActive.clear();
    this.userActive.clear();
    this.userWorkloadActive.clear();
  }

  private logRejection(
    scope: "global" | "user" | "workload" | "workload_user",
    workload: AIConcurrencyWorkload
  ): void {
    console.warn(
      `[AIConcurrencyLimiter] ${JSON.stringify({
        event: "concurrency_rejected",
        scope,
        workload,
        globalActive: this.globalActive,
        maxGlobal: this.config.maxGlobal,
        retryAfterSeconds: this.config.retryAfterSeconds,
      })}`
    );
  }
}

export const aiConcurrencyLimiter = new AIConcurrencyLimiter();
