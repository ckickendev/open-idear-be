// =============================================================================
//  AI WORKFLOW — PUBLIC BARREL
//  ai/workflow/index.ts
//
//  Standardized entry point for the sequential Agent workflow engine.
// =============================================================================

export {
  type WorkflowStage,
} from "./types";

export {
  Workflow,
} from "./executor";

export {
  CreateArticlePlanningWorkflow,
} from "./articlePlanning.workflow";

export {
  AssetUploadWorkflow,
  type AssetUploadInput,
} from "./assetUpload.workflow";

export {
  CreateArticleWorkflow,
} from "./createArticle.workflow";

export {
  ArticleTranslationWorkflow,
} from "./translation.workflow";

export {
  EditingWorkflow,
  type EditingWorkflowInput,
} from "./editing.workflow";

export {
  publishTaskRegistry,
  PublishTaskRegistry,
  type PublishTask,
  type PublishTaskResult,
  type PublishTaskContext,
} from "./publishTask.registry";

export {
  MetadataResultSchema,
  type MetadataResult,
  ReviewResultSchema,
  type ReviewResult,
  SEOResultSchema,
  type SEOResult,
  CategoryResultSchema,
  type CategoryResult,
} from "./publishTask.schema";

export {
  PublishingEngine,
  publishingEngine,
} from "./publishingEngine";

export {
  PublishingWorkflow,
  type PublishingWorkflowInput,
  type PublishPreflightReport,
} from "./publishing.workflow";

export {
  growthTaskRegistry,
  GrowthTaskRegistry,
  type GrowthTask,
  type GrowthTaskResult,
  type GrowthTaskContext,
} from "./growthTask.registry";

export {
  FAQResultSchema,
  type FAQResult,
  InternalLinkResultSchema,
  type InternalLinkResult,
  ComparisonTableResultSchema,
  type ComparisonTableResult,
  SocialPostResultSchema,
  type SocialPostResult,
  AffiliateResultSchema,
  type AffiliateResult,
  ContentGapResultSchema,
  type ContentGapResult,
} from "./growthTask.schema";

export {
  GrowthEngine,
  growthEngine,
} from "./growthEngine";

export {
  GrowthWorkflow,
  type GrowthWorkflowInput,
} from "./growth.workflow";

export {
  tutorialWorkflow,
  affiliateWorkflow,
  newsWorkflow,
  comparisonWorkflow,
} from "./orchestratedWorkflows";

export {
  publishChecklistRegistry,
  PublishChecklistRegistry,
  type ChecklistItemResult,
  type PublishChecklistRule,
} from "./publishChecklist";

export {
  publishingScheduler,
  PublishingScheduler,
  type PublishingStatus,
  type PublishingState,
  type PublishTransitionPayload,
} from "./publishingScheduler";

export {
  versionHistoryManager,
  VersionHistoryManager,
  type VersionType,
  type VersionEntry,
} from "./versionHistory";

export {
  postInsightsManager,
  PostInsightsManager,
  type ReadabilityMetrics,
  type PostInsightsResult,
} from "./postInsights";

export {
  publishValidator,
  PublishValidator,
  type ValidationIssue,
  type ValidationOptions,
} from "./publishValidator";

export {
  SmartPublishWorkflow,
  smartPublishWorkflow,
} from "./smartPublish.workflow";

export {
  SmartPublishInputSchema,
  type SmartPublishInput,
  SmartPublishResultSchema,
  type SmartPublishResult,
  type CoverImageSuggestion,
  type SEOValidation,
  type SEOIssue,
  type CategoryMatch,
} from "./smartPublish.schema";

export {
  ContentGenerationOrchestrator,
  contentGenerationOrchestrator,
  type TopicGenerationInput,
  type BriefGenerationInput,
  type OutlineGenerationInput,
  type ContentGenerationResult,
} from "./contentGeneration.orchestrator";

export {
  CanonicalPublishingPipeline,
  canonicalPublishingPipeline,
  type CanonicalSmartFillResult,
} from "./publishingPipeline";

export {
  CHECKPOINT_SCHEMA_VERSION,
  MAX_CHECKPOINT_BYTES,
  VALID_JOB_TRANSITIONS,
  InvalidJobTransitionError,
  CheckpointIntegrityError,
  assertValidJobTransition,
  validateCheckpointPayload,
  toSafeJobStatusView,
  type AIJobStatus,
  type WorkflowType,
  type WorkflowStageName,
  type WorkflowCheckpointPayload,
} from "./workflowCheckpoint.schema";

export {
  WorkflowCheckpointService,
  workflowCheckpointService,
  StaleWorkerError,
  JobRecoveryError,
  computeWorkflowFingerprint,
  computeStageIdempotencyKey,
  isPermanentWorkflowError,
  type WorkerLease,
} from "./workflowCheckpoint.service";

export {
  WorkflowJobProcessor,
  workflowJobProcessor,
  WorkflowDispatchInputSchema,
  type WorkflowDispatchInput,
} from "./workflowJobProcessor";
