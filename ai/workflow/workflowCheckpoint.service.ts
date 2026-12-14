// =============================================================================
//  WORKFLOW CHECKPOINT & RECOVERY SERVICE (Sprint 3 WP5.1D)
//  ai/workflow/workflowCheckpoint.service.ts
//
//  Durable MongoDB-backed checkpointing, atomic worker leasing, stale-worker
//  protection, idempotent stage execution, cancellation, and retention cleanup
//  reusing the existing `AIJob` collection (zero new infrastructure).
//
//  Honest Execution Guarantee:
//  - Provides at-least-once stage execution with checkpoint deduplication.
//  - If a process crashes AFTER an LLM provider returns but BEFORE
//    `saveStageCheckpoint()` commits to MongoDB, that stage will re-run once
//    upon recovery. Once persisted, completed stages are never re-invoked.
// =============================================================================

import crypto from "crypto";
import { classifyAIError } from "../execution/retryPolicy";
import {
  CHECKPOINT_SCHEMA_VERSION,
  CheckpointIntegrityError,
  InvalidJobTransitionError,
  assertNoForbiddenKeysOrLiveObjects,
  assertValidJobTransition,
  validateCheckpointPayload,
  type AIJobStatus,
  type WorkflowCheckpointPayload,
  type WorkflowStageName,
  type WorkflowType,
} from "./workflowCheckpoint.schema";
const { AIJob } = require("../../models");
const { redactSensitiveText } = require("../../utils/sanitizeError");

export const DEFAULT_JOB_LEASE_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_RETENTION_DAYS = 14;

export interface WorkerLease {
  readonly jobId: string;
  readonly workerId: string;
  readonly lockToken: string;
  expectedSeq: number;
}

export class StaleWorkerError extends Error {
  readonly status = 409;
  readonly code = "STALE_WORKER_LEASE";

  constructor(jobId: string) {
    super(`Rejected stale checkpoint/state write for AIJob "${jobId}": worker lease lost or sequence outdated.`);
    this.name = "StaleWorkerError";
  }
}

export class JobRecoveryError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "JobRecoveryError";
    this.status = status;
    this.code = code;
  }
}

export function computeWorkflowFingerprint(params: {
  userId: string;
  workflowType: WorkflowType;
  key: string;
  locale: string;
  promptVersion?: string;
}): string {
  const raw = `${params.userId}|${params.workflowType}|${params.key}|${params.locale}|${params.promptVersion || "v1"}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function computeStageIdempotencyKey(jobId: string, stage: WorkflowStageName, inputHash: string): string {
  return crypto
    .createHash("sha256")
    .update(`${jobId}|${stage}|${inputHash}`)
    .digest("hex");
}

export function isPermanentWorkflowError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { status?: number; code?: string };
  if (
    anyErr.status === 400 ||
    anyErr.status === 401 ||
    anyErr.status === 403 ||
    anyErr.status === 404 ||
    anyErr.status === 422 ||
    anyErr.code === "VALIDATION_ERROR" ||
    anyErr.code === "CHECKPOINT_INTEGRITY_ERROR" ||
    anyErr.code === "INVALID_EXECUTION_CONTEXT"
  ) {
    return true;
  }
  const classified = classifyAIError(err);
  return (
    classified.category === "auth_error" ||
    classified.category === "invalid_request" ||
    classified.category === "cancelled"
  );
}

export class WorkflowCheckpointService {
  private readonly model: any;

  constructor(aiJobModel?: any) {
    this.model = aiJobModel ?? AIJob;
  }

  /**
   * Idempotently creates or returns an existing workflow AIJob by `inputFingerprint`.
   * Duplicate queue delivery for an active/completed fingerprint does NOT spawn a duplicate job.
   */
  public async createOrFindWorkflowJob(params: {
    userId: string;
    workflowType: WorkflowType;
    capability: string;
    inputFingerprint: string;
    articleId?: string;
    workflowInput?: Record<string, unknown>;
    maxAttempts?: number;
    forceNew?: boolean;
  }): Promise<{ job: any; isExisting: boolean }> {
    if (params.workflowInput !== undefined) {
      assertNoForbiddenKeysOrLiveObjects(params.workflowInput, "workflowInput");
    }
    if (!params.forceNew) {
      const existing = await this.model.findOne({
        user: params.userId,
        inputFingerprint: params.inputFingerprint,
        status: { $in: ["queued", "pending", "processing", "completed"] },
      });
      if (existing) {
        return { job: existing, isExisting: true };
      }
    }

    const job = await this.model.create({
      type: params.workflowType,
      workflowType: params.workflowType,
      capability: params.capability,
      user: params.userId,
      articleId: params.articleId || null,
      inputFingerprint: params.inputFingerprint,
      status: "queued",
      currentStage: null,
      checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
      checkpointSeq: 0,
      checkpoint: null,
      workflowInput: params.workflowInput ?? null,
      stageIdempotencyKeys: {},
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 3,
      retryable: true,
      runAt: new Date(),
    });

    return { job, isExisting: false };
  }

  /**
   * Atomically claims a job for execution by a worker.
   * Eligible states:
   *   - `queued` or `pending` with `runAt <= now`
   *   - `processing` ONLY when its existing lease has expired (`lockedAt <= now - leaseTimeoutMs`)
   * Cancelled, completed, and actively leased jobs cannot be claimed.
   */
  public async claimJobForExecution(
    jobId: string,
    workerId: string,
    lockToken: string = crypto.randomBytes(12).toString("hex"),
    leaseTimeoutMs: number = DEFAULT_JOB_LEASE_MS
  ): Promise<{ job: any; lease: WorkerLease } | null> {
    const now = new Date();
    const expiredCutoff = new Date(now.getTime() - leaseTimeoutMs);

    const claimed = await this.model.findOneAndUpdate(
      {
        _id: jobId,
        $or: [
          { status: { $in: ["queued", "pending"] }, runAt: { $lte: now } },
          { status: "processing", lockedAt: { $lte: expiredCutoff } },
        ],
      },
      {
        $set: {
          status: "processing",
          lockedAt: now,
          lockedBy: workerId,
          lockToken,
          startedAt: now,
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );

    if (!claimed) {
      return null;
    }

    return {
      job: claimed,
      lease: {
        jobId: String(claimed._id),
        workerId,
        lockToken,
        expectedSeq: typeof claimed.checkpointSeq === "number" ? claimed.checkpointSeq : 0,
      },
    };
  }

  /**
   * Atomically persists a validated stage checkpoint using compare-and-set on
   * `(jobId, status: "processing", lockedBy, lockToken, checkpointSeq)`.
   * Rejects stale workers or out-of-order writes with `StaleWorkerError`.
   */
  public async saveStageCheckpoint(
    lease: WorkerLease,
    params: {
      workflowType: WorkflowType;
      stage: WorkflowStageName;
      stages: WorkflowCheckpointPayload["stages"];
      meta: WorkflowCheckpointPayload["meta"];
      stageIdempotencyKey?: string;
    }
  ): Promise<{ job: any; checkpoint: WorkflowCheckpointPayload }> {
    const nextSeq = lease.expectedSeq + 1;

    const payload = validateCheckpointPayload({
      version: CHECKPOINT_SCHEMA_VERSION,
      workflowType: params.workflowType,
      stage: params.stage,
      seq: nextSeq,
      savedAt: new Date().toISOString(),
      published: false,
      requiresHumanApproval: true,
      meta: params.meta,
      stages: params.stages,
    });

    const updateSet: Record<string, unknown> = {
      currentStage: params.stage,
      checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
      checkpointSeq: nextSeq,
      checkpoint: payload,
      lockedAt: new Date(), // Renew lease heartbeat on checkpoint commit
    };
    if (params.meta.articleId) {
      updateSet.articleId = params.meta.articleId;
    }
    if (params.stageIdempotencyKey) {
      updateSet[`stageIdempotencyKeys.${params.stage}`] = params.stageIdempotencyKey;
    }

    const updated = await this.model.findOneAndUpdate(
      {
        _id: lease.jobId,
        status: "processing",
        lockedBy: lease.workerId,
        lockToken: lease.lockToken,
        checkpointSeq: lease.expectedSeq,
      },
      { $set: updateSet },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new StaleWorkerError(lease.jobId);
    }

    lease.expectedSeq = nextSeq;
    return { job: updated, checkpoint: payload };
  }

  /**
   * Restores and strictly validates the latest persisted checkpoint from an AIJob.
   * Returns `null` when no checkpoint has been saved yet.
   * Throws `CheckpointIntegrityError` on version mismatch or corrupted payload.
   */
  public restoreValidatedCheckpoint(job: any): WorkflowCheckpointPayload | null {
    if (!job || !job.checkpoint) {
      return null;
    }
    if (job.checkpointVersion !== CHECKPOINT_SCHEMA_VERSION) {
      throw new CheckpointIntegrityError(
        `Incompatible checkpoint version "${job.checkpointVersion}" (expected ${CHECKPOINT_SCHEMA_VERSION}).`
      );
    }
    return validateCheckpointPayload(job.checkpoint);
  }

  /**
   * Atomically marks a workflow job as completed ONLY if the worker still owns
   * the active `processing` lease (never completes a cancelled or stale job).
   */
  public async completeJob(
    lease: WorkerLease,
    outputReference?: { refType: string; refId: string }
  ): Promise<any> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    const updated = await this.model.findOneAndUpdate(
      {
        _id: lease.jobId,
        status: "processing",
        lockedBy: lease.workerId,
        lockToken: lease.lockToken,
        checkpointSeq: lease.expectedSeq,
      },
      {
        $set: {
          status: "completed",
          completedAt: now,
          error: null,
          errorCode: null,
          lockedAt: null,
          lockedBy: null,
          lockToken: null,
          expiresAt,
          ...(outputReference ? { outputReference } : {}),
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new StaleWorkerError(lease.jobId);
    }
    return updated;
  }

  /**
   * Transitions an active job on failure:
   * - Permanent errors (400/401/403/404/422/validation/auth) or exhausted
   *   attempts -> terminal `failed` (`retryable: false`).
   * - Transient errors within `maxAttempts` -> `pending` (waiting/retryable)
   *   with bounded backoff `runAt`, preserving the latest checkpoint.
   */
  public async failJob(
    lease: WorkerLease,
    error: unknown,
    options: { attempts: number; maxAttempts: number; backoffMs?: number }
  ): Promise<any> {
    const permanent = isPermanentWorkflowError(error);
    const exhausted = options.attempts >= options.maxAttempts;
    const nextStatus: AIJobStatus = permanent || exhausted ? "failed" : "pending";
    const retryable = !permanent && !exhausted;

    const rawMsg = typeof error === "string" ? error : (error as any)?.message || "Workflow execution failed";
    const safeError = redactSensitiveText(rawMsg).slice(0, 500);
    const errorCode = (error as any)?.code || (permanent ? "PERMANENT_ERROR" : "TRANSIENT_ERROR");
    const now = new Date();
    const backoffMs = Math.min(Math.max(options.backoffMs ?? 5000, 1000), 60_000);
    const expiresAt =
      nextStatus === "failed"
        ? new Date(now.getTime() + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
        : null;

    const updated = await this.model.findOneAndUpdate(
      {
        _id: lease.jobId,
        status: "processing",
        lockedBy: lease.workerId,
        lockToken: lease.lockToken,
        checkpointSeq: lease.expectedSeq,
      },
      {
        $set: {
          status: nextStatus,
          retryable,
          error: safeError,
          errorCode,
          runAt: retryable ? new Date(now.getTime() + backoffMs) : now,
          lockedAt: null,
          lockedBy: null,
          lockToken: null,
          ...(expiresAt ? { expiresAt } : {}),
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new StaleWorkerError(lease.jobId);
    }
    return updated;
  }

  /**
   * Explicitly cancels a job (terminal). Cancelled jobs cannot be silently
   * resumed as ordinary failed jobs.
   */
  public async cancelJob(jobId: string, reason = "Cancelled by user"): Promise<any> {
    const existing = await this.model.findById(jobId);
    if (!existing) {
      throw new JobRecoveryError(404, "JOB_NOT_FOUND", `AIJob "${jobId}" not found.`);
    }
    assertValidJobTransition(existing.status, "cancelled");

    const now = new Date();
    const expiresAt = new Date(now.getTime() + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    const updated = await this.model.findOneAndUpdate(
      {
        _id: jobId,
        status: { $in: ["queued", "pending", "processing"] },
      },
      {
        $set: {
          status: "cancelled",
          retryable: false,
          cancelledAt: now,
          error: redactSensitiveText(reason).slice(0, 240),
          errorCode: "CANCELLED",
          lockedAt: null,
          lockedBy: null,
          lockToken: null,
          expiresAt,
        },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      throw new InvalidJobTransitionError(existing.status, "cancelled");
    }
    return updated;
  }

  /**
   * Authorized, idempotent resume for an eligible job.
   * Enforces owner or verified admin, rejects cancelled/completed/actively-leased
   * or permanent-error jobs, and atomically claims the job for execution.
   */
  public async resumeJob(params: {
    jobId: string;
    actorUserId: string;
    isAdmin?: boolean;
    workerId: string;
    lockToken?: string;
    leaseTimeoutMs?: number;
  }): Promise<{ job: any; lease: WorkerLease; checkpoint: WorkflowCheckpointPayload | null }> {
    const existing = await this.model.findById(params.jobId);
    if (!existing) {
      throw new JobRecoveryError(404, "JOB_NOT_FOUND", `AIJob "${params.jobId}" not found.`);
    }

    const isOwner = existing.user && String(existing.user) === String(params.actorUserId);
    if (!isOwner && !params.isAdmin) {
      throw new JobRecoveryError(403, "FORBIDDEN", "Access denied. You do not own this workflow job.");
    }

    if (existing.status === "cancelled") {
      throw new JobRecoveryError(409, "JOB_CANCELLED", "Cancelled jobs cannot be resumed.");
    }
    if (existing.status === "completed") {
      throw new JobRecoveryError(409, "JOB_COMPLETED", "Completed jobs do not need recovery.");
    }
    if (existing.retryable === false) {
      throw new JobRecoveryError(409, "JOB_NOT_RECOVERABLE", "Job failed with a permanent error and is not recoverable.");
    }

    const attempts = typeof existing.attempts === "number" ? existing.attempts : 0;
    const maxAttempts = typeof existing.maxAttempts === "number" ? existing.maxAttempts : 3;
    if (attempts >= maxAttempts) {
      throw new JobRecoveryError(409, "RETRY_EXHAUSTED", "Job has reached its maximum retry attempts.");
    }

    // Validate persisted checkpoint BEFORE claiming so corrupted checkpoints fail cleanly
    const checkpoint = this.restoreValidatedCheckpoint(existing);

    const now = new Date();
    const expiredCutoff = new Date(now.getTime() - (params.leaseTimeoutMs ?? DEFAULT_JOB_LEASE_MS));
    const lockToken = params.lockToken || crypto.randomBytes(12).toString("hex");

    const claimed = await this.model.findOneAndUpdate(
      {
        _id: params.jobId,
        retryable: { $ne: false },
        $or: [
          { status: { $in: ["queued", "pending", "failed"] } },
          { status: "processing", lockedAt: { $lte: expiredCutoff } },
        ],
      },
      {
        $set: {
          status: "processing",
          lockedAt: now,
          lockedBy: params.workerId,
          lockToken,
          startedAt: now,
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: "after" }
    );

    if (!claimed) {
      throw new JobRecoveryError(
        409,
        "JOB_ALREADY_CLAIMED",
        "Job is currently being processed by another active worker."
      );
    }

    return {
      job: claimed,
      lease: {
        jobId: String(claimed._id),
        workerId: params.workerId,
        lockToken,
        expectedSeq: typeof claimed.checkpointSeq === "number" ? claimed.checkpointSeq : 0,
      },
      checkpoint,
    };
  }

  /**
   * Releases an actively held workflow lease during graceful shutdown so
   * interrupted jobs return to `pending` immediately (preserving the latest
   * valid checkpoint) instead of remaining stranded until `DEFAULT_JOB_LEASE_MS`.
   * Never marks an unfinished workflow as `completed` or `failed`.
   */
  public async releaseLeaseForShutdown(
    lease: WorkerLease,
    reason = "Interrupted by graceful server shutdown"
  ): Promise<boolean> {
    const updated = await this.model.findOneAndUpdate(
      {
        _id: lease.jobId,
        status: "processing",
        lockedBy: lease.workerId,
        lockToken: lease.lockToken,
      },
      {
        $set: {
          status: "pending",
          retryable: true,
          error: redactSensitiveText(reason).slice(0, 240),
          errorCode: "INTERRUPTED_BY_SHUTDOWN",
          runAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          lockToken: null,
        },
      },
      { returnDocument: "after" }
    );
    return Boolean(updated);
  }

  /**
   * Prunes checkpoint and persisted workflowInput payloads from expired terminal
   * jobs (`completed | failed | cancelled`).
   * Strictly NEVER touches `status: "processing"`, `queued`, `pending`, or jobs
   * without an expired `expiresAt`.
   */
  public async cleanupExpiredCheckpoints(now: Date = new Date()): Promise<{ modifiedCount: number }> {
    const res = await this.model.updateMany(
      {
        status: { $in: ["completed", "failed", "cancelled"] },
        expiresAt: { $ne: null, $lte: now },
        $or: [{ checkpoint: { $ne: null } }, { workflowInput: { $ne: null } }],
      },
      {
        $set: { checkpoint: null, workflowInput: null },
      }
    );
    return { modifiedCount: res?.modifiedCount ?? 0 };
  }
}

export const workflowCheckpointService = new WorkflowCheckpointService();
