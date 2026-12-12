// =============================================================================
//  CANONICAL AGENT CONTRACTS & EXECUTION CONTEXT — BARREL EXPORT (WP5.1A)
//  ai/agent/canonical/index.ts
// =============================================================================

export {
  SUPPORTED_AGENT_LOCALES,
  ExecutionContextValidationError,
  CanonicalExecutionContextSchema,
  normalizeAgentLocale,
  createExecutionContext,
  toAgentOptions,
  toSerializableExecutionContext,
  type AgentLocale,
  type CanonicalExecutionContext,
  type CreateExecutionContextParams,
} from "./executionContext";

export {
  CanonicalAgentErrorCodeEnum,
  CanonicalAgentErrorSchema,
  CanonicalExecutionMetadataSchema,
  CanonicalPlannerInputSchema,
  CanonicalPlannerOutputSchema,
  CanonicalOutlineInputSchema,
  CanonicalOutlineOutputSchema,
  CanonicalWriterInputSchema,
  CanonicalWriterOutputSchema,
  CanonicalPublishCheckResultSchema,
  CanonicalPublisherInputSchema,
  CanonicalPublisherOutputSchema,
  adaptContentOutlineToLegacyPlannerOutline,
  adaptContentOutlineToPublisherPlan,
  adaptWriterOutputToCanonical,
  buildCanonicalPublisherOutput,
  type CanonicalAgentErrorCode,
  type CanonicalAgentError,
  type CanonicalExecutionMetadata,
  type CanonicalAgentRequest,
  type CanonicalAgentResponse,
  type CanonicalPlannerInput,
  type CanonicalPlannerOutput,
  type CanonicalOutlineInput,
  type CanonicalOutlineOutput,
  type CanonicalWriterInput,
  type CanonicalWriterOutput,
  type CanonicalPublishCheckResult,
  type CanonicalPublisherInput,
  type CanonicalPublisherOutput,
} from "./contracts";
