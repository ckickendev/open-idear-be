// =============================================================================
//  AI EXECUTION PLATFORM — PUBLIC BARREL
//  ai/execution/index.ts
// =============================================================================

export {
  type ExecutionPolicy,
  type ExecutionContext,
  type ExecutionResult,
  type ExecutionMiddleware,
  type ExecutionStage,
} from "./types";

export {
  type UserContext,
  type PromptContext,
  type ArticleContext,
  type SelectionContext,
  type EditorContextState,
  type PublishingContextState,
  type TelemetryMetadata,
  ExecutionContextContainer,
} from "./context";

export {
  MetricsMiddleware,
  TelemetryLoggingMiddleware,
  CacheMiddleware,
  BudgetMiddleware,
  SafetyMiddleware,
  JsonSelfHealingMiddleware,
  RetryMiddleware,
} from "./middleware";

export {
  ExecutionPipeline,
} from "./pipeline";

export {
  PolicyRegistry,
  policyRegistry,
} from "./policy";

export {
  ExecutionFacade,
  aiExecutionFacade,
} from "./facade";

export {
  classifyAIError,
  computeBackoffDelayMs,
  extractRetryAfterMs,
  sleepWithAbort,
  executeWithRetryPolicy,
  executeProviderWithPolicy,
  DEFAULT_RETRY_POLICY,
  type ClassifiedAIError,
  type ClassifiedErrorCategory,
  type RetryPolicyConfig,
  type RetryObservabilityMetadata,
  type RetryExecutionResult,
} from "./retryPolicy";

export { replacementModel } from "./modelFallback";

export {
  AIConcurrencyLimiter,
  ConcurrencyLimitError,
  aiConcurrencyLimiter,
  buildDefaultConcurrencyConfig,
  type AIConcurrencyConfig,
  type AIConcurrencyWorkload,
  type ConcurrencyPermit,
  type ConcurrencySnapshot,
  type WorkloadConcurrencyConfig,
} from "./concurrencyLimiter";
