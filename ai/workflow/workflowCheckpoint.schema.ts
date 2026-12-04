// =============================================================================
//  WORKFLOW CHECKPOINT SCHEMA, STATE MACHINE & SAFE PROJECTION (Sprint 3 WP5.1D)
//  ai/workflow/workflowCheckpoint.schema.ts
//
//  Design Decisions:
//  - Formalizes the AIJob state machine using the existing status vocabulary
//    (`queued`, `pending`, `processing`, `completed`, `failed`, `cancelled`).
//  - Validates checkpoint structure, version compatibility, size bounds
//    (MAX_CHECKPOINT_BYTES = 256 KB), and strips/rejects sensitive runtime fields.
//  - Validates restored stage outputs against canonical WP5.1A/WP5.1B Zod schemas
//    before handing them to downstream agents.
//  - Enforces human-approval invariant (`published: false`, `requiresHumanApproval: true`).
// =============================================================================

import { z } from "zod";
import { PlannerSchema } from "../agent/planner.schema";
import { ContentOutlineSchema } from "../content-studio/schemas";
import { CanonicalWriterOutputSchema, CanonicalPublisherOutputSchema } from "../agent/canonical";
import { ResearchReportSchema } from "../research/evidence.schema";
import { FactCheckReportSchema } from "../research/factCheck.schema";
import { AEOReportSchema } from "../research/aeo.schema";

export const CHECKPOINT_SCHEMA_VERSION = 1;
export const MAX_CHECKPOINT_BYTES = 256 * 1024; // 256 KB strict upper bound

export const JOB_STATUSES = [
  "queued",
  "pending",
  "processing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type AIJobStatus = (typeof JOB_STATUSES)[number];

export const WORKFLOW_TYPES = ["content_generation", "publishing_preparation"] as const;
export type WorkflowType = (typeof WORKFLOW_TYPES)[number];

export const CONTENT_GENERATION_STAGES = [
  "validated",
  "research",
  "planning",
  "outline",
  "writing",
  "fact_check",
  "aeo",
  "draft_validation",
  "draft_ready",
] as const;

export const PUBLISHING_PREPARATION_STAGES = [
  "preflight",
  "required_fields",
  "smart_publish",
  "preparation_ready",
] as const;

export type WorkflowStageName =
  | (typeof CONTENT_GENERATION_STAGES)[number]
  | (typeof PUBLISHING_PREPARATION_STAGES)[number];

/**
 * Valid AIJob state transitions.
 * - `completed` and `cancelled` are strictly terminal (cancelled jobs can NEVER
 *   be silently resumed as ordinary failed jobs).
 * - `failed` may transition to `pending` or `processing` ONLY via explicit
 *   authorized recovery when retryable and within maxAttempts.
 */
export const VALID_JOB_TRANSITIONS: Readonly<Record<AIJobStatus, readonly AIJobStatus[]>> = {
  queued: ["processing", "cancelled", "failed"],
  pending: ["processing", "cancelled", "failed"],
  processing: ["pending", "completed", "failed", "cancelled"],
  failed: ["pending", "processing"],
  completed: [],
  cancelled: [],
};

export class InvalidJobTransitionError extends Error {
  readonly status = 409;
  readonly code = "INVALID_JOB_TRANSITION";

  constructor(from: string, to: string) {
    super(`Invalid AIJob transition from "${from}" to "${to}".`);
    this.name = "InvalidJobTransitionError";
  }
}

export class CheckpointIntegrityError extends Error {
  readonly status = 422;
  readonly code = "CHECKPOINT_INTEGRITY_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "CheckpointIntegrityError";
  }
}

export function assertValidJobTransition(from: AIJobStatus, to: AIJobStatus): void {
  const allowed = VALID_JOB_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new InvalidJobTransitionError(from, to);
  }
}

/**
 * Keys that MUST NEVER be persisted inside MongoDB checkpoints.
 */
const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  "apikey",
  "api_key",
  "token",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "signal",
  "abortsignal",
  "provider",
  "db",
  "connection",
  "rawprompt",
  "systemprompt",
]);

export function assertNoForbiddenKeysOrLiveObjects(value: unknown, pathLabel = "checkpoint", depth = 0): void {
  if (depth > 20) {
    throw new CheckpointIntegrityError(`Checkpoint nesting depth exceeded at ${pathLabel}.`);
  }
  if (value === null || value === undefined) return;
  if (typeof value === "function" || typeof value === "symbol") {
    throw new CheckpointIntegrityError(`Non-serializable value (${typeof value}) at ${pathLabel}.`);
  }
  if (typeof value !== "object") return;

  // Reject AbortSignal or class instances with non-plain prototypes (except Date / Array)
  if (typeof AbortSignal !== "undefined" && value instanceof AbortSignal) {
    throw new CheckpointIntegrityError(`AbortSignal cannot be persisted at ${pathLabel}.`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoForbiddenKeysOrLiveObjects(value[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null && !(value instanceof Date)) {
    throw new CheckpointIntegrityError(`Live runtime object cannot be persisted at ${pathLabel}.`);
  }

  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CHECKPOINT_KEYS.has(k.toLowerCase())) {
      throw new CheckpointIntegrityError(`Forbidden sensitive/runtime key "${k}" at ${pathLabel}.`);
    }
    assertNoForbiddenKeysOrLiveObjects(v, `${pathLabel}.${k}`, depth + 1);
  }
}

export const CheckpointExecutionMetaSchema = z.object({
  requestId: z.string().min(1).max(128),
  locale: z.enum(["en", "vi"]),
  featureId: z.string().max(128).optional(),
  promptVersion: z.string().max(64).optional(),
  brandVoiceId: z.string().max(128).optional(),
  articleId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
});

export const WorkflowCheckpointPayloadSchema = z.object({
  version: z.literal(CHECKPOINT_SCHEMA_VERSION),
  workflowType: z.enum(WORKFLOW_TYPES),
  stage: z.string().min(1).max(64),
  seq: z.number().int().nonnegative(),
  savedAt: z.string().min(1),
  published: z.literal(false),
  requiresHumanApproval: z.literal(true),
  meta: CheckpointExecutionMetaSchema,
  stages: z
    .object({
      research: ResearchReportSchema.optional(),
      plan: PlannerSchema.optional(),
      outline: ContentOutlineSchema.optional(),
      writer: CanonicalWriterOutputSchema.optional(),
      factCheck: FactCheckReportSchema.optional(),
      aeo: AEOReportSchema.optional(),
      draftPostId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
      preflight: CanonicalPublisherOutputSchema.optional(),
      smartPublish: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
});

export type WorkflowCheckpointPayload = z.infer<typeof WorkflowCheckpointPayloadSchema>;

/**
 * Validates checkpoint payload structure, version, forbidden keys, live objects,
 * and serialized byte size BEFORE persisting or restoring.
 */
export function validateCheckpointPayload(raw: unknown): WorkflowCheckpointPayload {
  assertNoForbiddenKeysOrLiveObjects(raw);

  const parsed = WorkflowCheckpointPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const p = issue?.path?.join(".") || "checkpoint";
    throw new CheckpointIntegrityError(
      `Invalid checkpoint payload (${p}): ${issue?.message || "schema validation failed"}`
    );
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(parsed.data), "utf8");
  if (serializedBytes > MAX_CHECKPOINT_BYTES) {
    throw new CheckpointIntegrityError(
      `Checkpoint payload exceeds maximum size (${serializedBytes} > ${MAX_CHECKPOINT_BYTES} bytes).`
    );
  }

  return parsed.data;
}

const STAGE_PROGRESS_MAP: Record<string, number> = {
  validated: 10,
  research: 20,
  planning: 30,
  outline: 45,
  writing: 75,
  fact_check: 85,
  aeo: 88,
  draft_validation: 90,
  draft_ready: 100,
  preflight: 35,
  required_fields: 60,
  smart_publish: 85,
  preparation_ready: 100,
};

/**
 * Safe client-facing AIJob status projection.
 * NEVER exposes internal checkpoint payloads, prompts, BrandVoice details,
 * lock tokens, or provider credentials.
 */
export function toSafeJobStatusView(job: any): {
  jobId: string;
  workflowType: string | null;
  status: AIJobStatus;
  currentStage: string | null;
  progressPercent: number;
  recoverable: boolean;
  canResume: boolean;
  articleId: string | null;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  errorCode: string | null;
  updatedAt: Date | string | null;
} {
  const status: AIJobStatus = job.status || "queued";
  const attempts = typeof job.attempts === "number" ? job.attempts : 0;
  const maxAttempts = typeof job.maxAttempts === "number" ? job.maxAttempts : 3;
  const isRetryable = job.retryable !== false;

  const recoverable =
    status !== "completed" &&
    status !== "cancelled" &&
    isRetryable &&
    attempts < maxAttempts;

  const canResume =
    recoverable && (status === "failed" || status === "pending" || status === "queued");

  const progressPercent =
    status === "completed"
      ? 100
      : job.currentStage && STAGE_PROGRESS_MAP[job.currentStage] !== undefined
        ? STAGE_PROGRESS_MAP[job.currentStage]
        : 0;

  return {
    jobId: String(job._id),
    workflowType: job.workflowType || job.type || null,
    status,
    currentStage: job.currentStage || null,
    progressPercent,
    recoverable,
    canResume,
    articleId: job.articleId ? String(job.articleId) : null,
    attempts,
    maxAttempts,
    error: job.error || null,
    errorCode: job.errorCode || null,
    updatedAt: job.updatedAt || null,
  };
}
