// =============================================================================
//  UNIFIED AI EXECUTION RETRY & FAILOVER GOVERNANCE
//  ai/execution/retryPolicy.ts
//
//  Single authoritative retry, backoff, Retry-After, timeout, and error
//  classification layer for all OpenIdear AI executions (ExecutionPipeline,
//  streaming pre-first-token connect, and direct provider callers).
//
//  Distinguishes three separate mechanisms:
//   1. Retry       — same provider/model after transient error, bounded by
//                    maxAttempts + maxTotalDurationMs, exponential backoff + jitter
//   2. Failover    — alternate model/provider ONLY on failover-eligible errors
//                    (model_not_found, service_unavailable, rate_limited)
//   3. Self-heal   — structured-output repair (parse_error), handled separately
//                    with at most 1 repair attempt and zero nested retries
// =============================================================================

import { AIError, type AIErrorCode } from "../provider/types";
import {
  aiConcurrencyLimiter,
  ConcurrencyLimitError,
  type AIConcurrencyLimiter,
  type AIConcurrencyWorkload,
} from "./concurrencyLimiter";

export type ClassifiedErrorCategory =
  | "cancelled"
  | "parse_error"
  | "auth_error"
  | "invalid_request"
  | "quota_exceeded"
  | "rate_limited"
  | "service_unavailable"
  | "model_not_found"
  | "timeout"
  | "network"
  | "permanent";

export interface ClassifiedAIError {
  readonly category: ClassifiedErrorCategory;
  readonly code: AIErrorCode;
  readonly retryable: boolean;
  readonly failoverEligible: boolean;
  readonly selfHealEligible: boolean;
  readonly retryAfterMs?: number | undefined;
  readonly statusCode?: number | undefined;
  readonly reason: string;
}

export interface RetryPolicyConfig {
  readonly maxAttempts?: number | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly backoffMultiplier?: number | undefined;
  readonly jitterRatio?: number | undefined;
  readonly maxTotalDurationMs?: number | undefined;
  readonly attemptTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly metadata?: RetryObservabilityMetadata | undefined;
  readonly concurrency?: {
    readonly userId?: string | undefined;
    readonly workload?: AIConcurrencyWorkload | undefined;
    readonly limiter?: AIConcurrencyLimiter | undefined;
    readonly skip?: boolean | undefined;
  } | undefined;
}

export interface RetryObservabilityMetadata {
  readonly executionId?: string | undefined;
  readonly featureId?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly operation?: string | undefined;
}

export interface RetryExecutionResult<T> {
  readonly value: T;
  readonly attempts: number;
  readonly retryCount: number;
  readonly elapsedMs: number;
}

export const DEFAULT_RETRY_POLICY = {
  maxAttempts: 3,
  hardMaxAttempts: 5,
  initialDelayMs: 500,
  maxDelayMs: 15_000,
  backoffMultiplier: 2,
  jitterRatio: 0.25,
  maxTotalDurationMs: 60_000,
} as const;

/**
 * Extracts HTTP status code from an AIError, Axios-like error, or SDK error.
 */
function extractStatusCode(err: any): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const candidates = [
    err.statusCode,
    err.status,
    err.response?.status,
    err.cause?.statusCode,
    err.cause?.status,
    err.cause?.response?.status,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c >= 100 && c < 600) {
      return c;
    }
  }
  return undefined;
}

/**
 * Parses Retry-After duration (ms) from:
 * - numeric `retryAfterMs`
 * - HTTP `Retry-After` header (seconds or HTTP-date)
 * - Google RPC `errorDetails` (`type.googleapis.com/google.rpc.RetryInfo` -> `retryDelay: "41s"`)
 * - message hints like `"retry in 5s"` or `"retry after 10 seconds"`
 */
export function extractRetryAfterMs(err: any): number | undefined {
  if (!err || typeof err !== "object") return undefined;

  if (typeof err.retryAfterMs === "number" && err.retryAfterMs > 0) {
    return err.retryAfterMs;
  }

  // Check HTTP headers on error or cause
  const headerSources = [
    err.headers,
    err.response?.headers,
    err.cause?.headers,
    err.cause?.response?.headers,
  ];
  for (const headers of headerSources) {
    if (!headers) continue;
    const raw =
      typeof headers.get === "function"
        ? headers.get("retry-after")
        : headers["retry-after"] ?? headers["Retry-After"];
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      const parsed = parseRetryAfterHeaderValue(String(raw).trim());
      if (parsed !== undefined) return parsed;
    }
  }

  // Check Google RPC errorDetails (e.g. Gemini 429 RetryInfo)
  const detailsSources = [err.errorDetails, err.cause?.errorDetails];
  for (const details of detailsSources) {
    if (!Array.isArray(details)) continue;
    for (const item of details) {
      if (item && typeof item.retryDelay === "string") {
        const match = item.retryDelay.match(/^(\d+(?:\.\d+)?)s$/i);
        if (match) {
          return Math.ceil(parseFloat(match[1]) * 1000);
        }
      }
    }
  }

  // Check message hint
  const msg = String(err.message || err.cause?.message || "");
  const msgMatch = msg.match(/retry(?:\s+after|\s+in)?\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)/i);
  if (msgMatch) {
    return Math.ceil(parseFloat(msgMatch[1]) * 1000);
  }

  return undefined;
}

function parseRetryAfterHeaderValue(value: string): number | undefined {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric * 1000);
  }
  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

/**
 * Inspects Gemini/Google RPC QuotaFailure metadata and error message to distinguish
 * permanent daily/billing quota exhaustion from temporary RPM/TPM rate limiting.
 */
function isQuotaExhaustedError(err: any, lowerMessage: string): boolean {
  const detailsSources = [err?.errorDetails, err?.cause?.errorDetails];
  for (const details of detailsSources) {
    if (!Array.isArray(details)) continue;
    for (const item of details) {
      if (Array.isArray(item?.violations)) {
        for (const v of item.violations) {
          const qid = String(v?.quotaId || "").toLowerCase();
          const metric = String(v?.quotaMetric || "").toLowerCase();
          if (
            qid.includes("perday") ||
            qid.includes("daily") ||
            qid.includes("billing") ||
            metric.includes("daily")
          ) {
            return true;
          }
        }
      }
    }
  }

  return (
    lowerMessage.includes("per day") ||
    lowerMessage.includes("daily quota") ||
    lowerMessage.includes("requests per day") ||
    lowerMessage.includes("billing") ||
    lowerMessage.includes("insufficient_quota") ||
    lowerMessage.includes("account quota") ||
    lowerMessage.includes("credit balance") ||
    lowerMessage.includes("limit exceeded on free tier")
  );
}

/**
 * Classifies any thrown error into an explicit governance category.
 * Unknown errors default to non-retryable permanent errors.
 */
export function classifyAIError(err: unknown): ClassifiedAIError {
  const anyErr = err as any;
  const statusCode = extractStatusCode(anyErr);
  const retryAfterMs = extractRetryAfterMs(anyErr);
  const message =
    anyErr instanceof Error
      ? anyErr.message
      : typeof anyErr === "string"
        ? anyErr
        : "Unknown AI error";
  const lower = message.toLowerCase();

  // 0. Concurrency limit exhausted — stop immediately, never retry or failover
  if (anyErr instanceof ConcurrencyLimitError || anyErr?.code === "CONCURRENCY_LIMIT_EXCEEDED") {
    return {
      category: "permanent",
      code: "rate_limited",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: false,
      retryAfterMs: typeof anyErr.retryAfterSeconds === "number" ? anyErr.retryAfterSeconds * 1000 : undefined,
      statusCode: 429,
      reason: "concurrency_limit_exceeded",
    };
  }

  // 1. Cancellation — stop immediately
  if (
    (anyErr instanceof AIError && anyErr.code === "cancelled") ||
    anyErr?.name === "AbortError" ||
    anyErr?.name === "AbortSignalError" ||
    lower.includes("cancelled") ||
    lower.includes("aborted")
  ) {
    return {
      category: "cancelled",
      code: "cancelled",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode,
      reason: "request_cancelled",
    };
  }

  // 2. Structured output / JSON parse error — self-healing only, never retry/failover
  if (anyErr instanceof AIError && anyErr.code === "parse_error") {
    return {
      category: "parse_error",
      code: "parse_error",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: true,
      statusCode,
      reason: "invalid_structured_output",
    };
  }

  // 3. Authentication / Authorization (401 / 403) — permanent
  if (
    (anyErr instanceof AIError && anyErr.code === "auth_error") ||
    statusCode === 401 ||
    statusCode === 403 ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthorized") ||
    lower.includes("permission_denied") ||
    lower.includes("forbidden")
  ) {
    return {
      category: "auth_error",
      code: "auth_error",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode: statusCode ?? 401,
      reason: "auth_failure",
    };
  }

  // 4. Billing / Daily Quota Exhausted (429 permanent) — stop immediately
  if (
    (anyErr instanceof AIError && anyErr.code === "quota_exceeded") ||
    isQuotaExhaustedError(anyErr, lower)
  ) {
    return {
      category: "quota_exceeded",
      code: "quota_exceeded",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode: statusCode ?? 429,
      reason: "quota_exhausted",
    };
  }

  // 5. Temporary Rate Limit (429 RPM/TPM) — retryable + failover-eligible
  if (
    (anyErr instanceof AIError && anyErr.code === "rate_limited") ||
    statusCode === 429 ||
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("resource_exhausted")
  ) {
    return {
      category: "rate_limited",
      code: "rate_limited",
      retryable: true,
      failoverEligible: true,
      selfHealEligible: false,
      retryAfterMs,
      statusCode: statusCode ?? 429,
      reason: "rate_limited",
    };
  }

  // 6. Model Not Found / Deprecated (404) — NOT retryable on same model, YES failover-eligible
  if (
    (anyErr instanceof AIError && anyErr.code === "model_not_found") ||
    statusCode === 404 ||
    lower.includes("404") ||
    lower.includes("not found") ||
    lower.includes("no longer available")
  ) {
    return {
      category: "model_not_found",
      code: "model_not_found",
      retryable: false,
      failoverEligible: true,
      selfHealEligible: false,
      statusCode: statusCode ?? 404,
      reason: "model_not_found",
    };
  }

  // 7. Invalid Request / Permanent 4xx (400, 422, etc.) — permanent
  if (
    (anyErr instanceof AIError && anyErr.code === "invalid_request") ||
    (statusCode !== undefined && statusCode >= 400 && statusCode < 500) ||
    lower.includes("400") ||
    lower.includes("bad request") ||
    lower.includes("invalid argument") ||
    lower.includes("invalid request")
  ) {
    return {
      category: "invalid_request",
      code: "invalid_request",
      retryable: false,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode: statusCode ?? 400,
      reason: "invalid_request",
    };
  }

  // 8. Temporary Provider 5xx / Overloaded — retryable + failover-eligible
  if (
    (anyErr instanceof AIError && anyErr.code === "service_unavailable") ||
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("service unavailable") ||
    lower.includes("internal error")
  ) {
    return {
      category: "service_unavailable",
      code: "service_unavailable",
      retryable: true,
      failoverEligible: true,
      selfHealEligible: false,
      retryAfterMs,
      statusCode: statusCode ?? 503,
      reason: "provider_5xx",
    };
  }

  // 9. Timeout — retryable
  if (
    (anyErr instanceof AIError && anyErr.code === "timeout") ||
    anyErr?.code === "ETIMEDOUT" ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("deadline")
  ) {
    return {
      category: "timeout",
      code: "timeout",
      retryable: true,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode,
      reason: "network_timeout",
    };
  }

  // 10. Network / Connection Failure — retryable
  if (
    (anyErr instanceof AIError && anyErr.code === "network") ||
    anyErr?.code === "ECONNRESET" ||
    anyErr?.code === "ECONNREFUSED" ||
    anyErr?.code === "ENOTFOUND" ||
    anyErr?.code === "EAI_AGAIN" ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("failed to parse stream") ||
    lower.includes("network")
  ) {
    return {
      category: "network",
      code: "network",
      retryable: true,
      failoverEligible: false,
      selfHealEligible: false,
      statusCode,
      reason: "network_failure",
    };
  }

  // 11. Default — treat unknown errors as permanent (non-retryable)
  return {
    category: "permanent",
    code: anyErr instanceof AIError ? anyErr.code : "model_error",
    retryable: false,
    failoverEligible: false,
    selfHealEligible: false,
    statusCode,
    reason: "permanent_error",
  };
}

/**
 * Computes exponential backoff with jitter, respecting Retry-After when present,
 * clamped to maxDelayMs.
 */
export function computeBackoffDelayMs(
  attempt: number,
  options: {
    initialDelayMs: number;
    maxDelayMs: number;
    backoffMultiplier: number;
    jitterRatio: number;
    retryAfterMs?: number | undefined;
  }
): number {
  const { initialDelayMs, maxDelayMs, backoffMultiplier, jitterRatio, retryAfterMs } = options;

  if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
    return Math.min(Math.ceil(retryAfterMs), maxDelayMs);
  }

  const base = initialDelayMs * Math.pow(backoffMultiplier, Math.max(0, attempt - 1));
  const capped = Math.min(base, maxDelayMs);
  const jitter = Math.floor(Math.random() * capped * Math.max(0, Math.min(1, jitterRatio)));
  return Math.min(Math.ceil(capped + jitter), maxDelayMs);
}

/**
 * Abortable sleep. Immediately clears timer and rejects with AIError("cancelled")
 * if `signal` is aborted before `ms` elapses.
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new AIError("Request was cancelled during backoff.", "cancelled", false, signal.reason)
    );
  }
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new AIError("Request was cancelled during backoff.", "cancelled", false, signal?.reason)
      );
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function logRetryEvent(event: {
  status: "retrying" | "succeeded" | "failed" | "failover";
  attempt: number;
  maxAttempts: number;
  reason?: string | undefined;
  delayMs?: number | undefined;
  metadata?: RetryObservabilityMetadata | undefined;
}): void {
  const payload = {
    executionId: event.metadata?.executionId || undefined,
    featureId: event.metadata?.featureId || undefined,
    provider: event.metadata?.provider || undefined,
    model: event.metadata?.model || undefined,
    operation: event.metadata?.operation || undefined,
    attempt: event.attempt,
    maxAttempts: event.maxAttempts,
    status: event.status,
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
  };

  if (event.status === "retrying" || event.status === "failover") {
    console.warn(`[AIRetryPolicy] ${JSON.stringify(payload)}`);
  } else if (event.status === "failed") {
    console.error(`[AIRetryPolicy] ${JSON.stringify(payload)}`);
  }
}

/**
 * Executes an async operation under the single authoritative retry policy.
 * Enforces maxAttempts, maxTotalDurationMs, attemptTimeoutMs, Retry-After,
 * exponential backoff with jitter, and AbortSignal cancellation.
 */
export async function executeWithRetryPolicy<T>(
  fn: (ctx: { attempt: number; signal: AbortSignal }) => Promise<T>,
  config: RetryPolicyConfig = {}
): Promise<RetryExecutionResult<T>> {
  const maxAttempts = Math.max(
    1,
    Math.min(
      config.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
      DEFAULT_RETRY_POLICY.hardMaxAttempts
    )
  );
  const initialDelayMs = Math.max(0, config.initialDelayMs ?? DEFAULT_RETRY_POLICY.initialDelayMs);
  const maxDelayMs = Math.max(initialDelayMs, config.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs);
  const backoffMultiplier = Math.max(1, config.backoffMultiplier ?? DEFAULT_RETRY_POLICY.backoffMultiplier);
  const jitterRatio = config.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio;
  const maxTotalDurationMs = Math.max(
    100,
    config.maxTotalDurationMs ?? DEFAULT_RETRY_POLICY.maxTotalDurationMs
  );
  const attemptTimeoutMs = config.attemptTimeoutMs;

  const startTime = Date.now();
  let lastError: AIError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (config.signal?.aborted) {
      throw new AIError("Request was cancelled.", "cancelled", false, config.signal.reason);
    }

    const elapsedBeforeAttempt = Date.now() - startTime;
    const remainingBudgetMs = maxTotalDurationMs - elapsedBeforeAttempt;
    if (attempt > 1 && remainingBudgetMs <= 0) {
      throw (
        lastError ||
        new AIError(
          `AI execution exceeded max total duration of ${maxTotalDurationMs}ms.`,
          "timeout",
          false
        )
      );
    }

    // Create per-attempt AbortController bound to caller signal and timeout
    const attemptController = new AbortController();
    const onCallerAbort = () => attemptController.abort(config.signal?.reason);
    if (config.signal) {
      config.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let timeoutTriggered = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const effectiveTimeoutMs = attemptTimeoutMs
      ? Math.min(attemptTimeoutMs, Math.max(50, remainingBudgetMs))
      : undefined;

    if (effectiveTimeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        timeoutTriggered = true;
        attemptController.abort(
          new Error(`AI attempt timed out after ${effectiveTimeoutMs}ms.`)
        );
      }, effectiveTimeoutMs);
    }

    const skipConcurrency = config.concurrency?.skip === true;
    const limiter = config.concurrency?.limiter ?? aiConcurrencyLimiter;
    let permit: ReturnType<AIConcurrencyLimiter["acquire"]> | undefined;

    try {
      if (!skipConcurrency) {
        permit = limiter.acquire({
          userId: config.concurrency?.userId,
          workload: config.concurrency?.workload ?? "ai_text",
          signal: attemptController.signal,
        });
      }
      const value = await fn({ attempt, signal: attemptController.signal });
      return {
        value,
        attempts: attempt,
        retryCount: attempt - 1,
        elapsedMs: Date.now() - startTime,
      };
    } catch (rawErr: unknown) {
      // Preserve ConcurrencyLimitError directly without retrying or wrapping
      if (rawErr instanceof ConcurrencyLimitError) {
        throw rawErr;
      }

      let errToClassify: unknown = rawErr;
      if (timeoutTriggered && !config.signal?.aborted) {
        errToClassify = new AIError(
          `AI attempt timed out after ${effectiveTimeoutMs}ms.`,
          "timeout",
          true,
          rawErr
        );
      }

      const classified = classifyAIError(errToClassify);
      const normalized =
        errToClassify instanceof AIError && errToClassify.code === classified.code
          ? errToClassify
          : new AIError(
              errToClassify instanceof Error ? errToClassify.message : String(errToClassify),
              classified.code,
              classified.retryable,
              rawErr,
              classified.retryAfterMs,
              classified.statusCode
            );

      lastError = normalized;

      const canRetry = classified.retryable && attempt < maxAttempts;
      if (!canRetry) {
        if (attempt > 1 || !classified.retryable) {
          logRetryEvent({
            status: "failed",
            attempt,
            maxAttempts,
            reason: classified.reason,
            metadata: config.metadata,
          });
        }
        throw normalized;
      }

      // Release permit BEFORE sleeping in retry backoff so slots are never held idle
      if (permit) {
        permit.release();
        permit = undefined;
      }

      const delayMs = computeBackoffDelayMs(attempt, {
        initialDelayMs,
        maxDelayMs,
        backoffMultiplier,
        jitterRatio,
        retryAfterMs: classified.retryAfterMs,
      });

      const remainingAfterError = maxTotalDurationMs - (Date.now() - startTime);
      if (delayMs >= remainingAfterError) {
        logRetryEvent({
          status: "failed",
          attempt,
          maxAttempts,
          reason: `max_total_duration_exceeded:${classified.reason}`,
          metadata: config.metadata,
        });
        throw normalized;
      }

      logRetryEvent({
        status: "retrying",
        attempt,
        maxAttempts,
        reason: classified.reason,
        delayMs,
        metadata: config.metadata,
      });

      await sleepWithAbort(delayMs, config.signal);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      config.signal?.removeEventListener("abort", onCallerAbort);
      if (permit) {
        permit.release();
        permit = undefined;
      }
    }
  }

  throw lastError || new AIError("AI execution failed after maximum attempts.", "model_error", false);
}

/**
 * Convenience wrapper for direct provider callers (CourseIntelligence, KnowledgeCheck,
 * Tutor, Transcript, OCR) so they reuse the exact same bounded retry & timeout policy.
 */
export async function executeProviderWithPolicy<T>(
  fn: (ctx: { attempt: number; signal: AbortSignal }) => Promise<T>,
  options: {
    maxAttempts?: number | undefined;
    attemptTimeoutMs?: number | undefined;
    maxTotalDurationMs?: number | undefined;
    signal?: AbortSignal | undefined;
    userId?: string | undefined;
    workload?: AIConcurrencyWorkload | undefined;
    limiter?: AIConcurrencyLimiter | undefined;
    metadata?: RetryObservabilityMetadata | undefined;
  } = {}
): Promise<T> {
  const result = await executeWithRetryPolicy(fn, {
    maxAttempts: options.maxAttempts ?? 2,
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    maxTotalDurationMs: options.maxTotalDurationMs ?? 45_000,
    attemptTimeoutMs: options.attemptTimeoutMs ?? 30_000,
    signal: options.signal,
    concurrency: {
      userId: options.userId,
      workload: options.workload ?? "ai_text",
      limiter: options.limiter,
    },
    metadata: options.metadata,
  });
  return result.value;
}
