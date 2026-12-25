// =============================================================================
//  WORKFLOW JOB PROCESSOR — EXECUTE, DISPATCH, RESUME & CANCEL (Sprint 4 S4-INT-01)
//  ai/workflow/workflowJobProcessor.ts
//
//  Bridges HTTP / API workflow requests and `AIJob` persistent checkpoints to
//  `ContentGenerationOrchestrator`:
//    - Validates dispatch inputs via canonical Zod schemas (`ContentIdeaSchema`,
//      `ContentBriefSchema`, `ContentOutlineSchema`).
//    - Guarantees `POST /ai/v1/jobs/:jobId/resume` verifies dispatch capability
//      and valid `workflowInput` BEFORE claiming a lease (never leaving a job
//      stuck in `processing` without a real execution path).
//    - Preserves `lockToken` and `checkpointSeq` compare-and-set fencing,
//      expired-lease recovery, concurrent-resume protection, and cooperative
//      `AbortSignal` cancellation.
//    - Enforces `published: false` and `requiresHumanApproval: true`.
// =============================================================================

import crypto from "crypto";
import mongoose from "mongoose";
import { z } from "zod";
import {
  ContentIdeaSchema,
  ContentBriefSchema,
  ContentOutlineSchema,
} from "../content-studio/schemas";
import { BrandVoiceService } from "../brand-voice/brandVoice.service";
import { createExecutionContext } from "../agent/canonical";
import type { ArticleBlock } from "../content/contentStructure.service";
import {
  ContentGenerationOrchestrator,
  contentGenerationOrchestrator,
  type ContentGenerationResult,
} from "./contentGeneration.orchestrator";
import {
  WorkflowCheckpointService,
  JobRecoveryError,
  computeWorkflowFingerprint,
  type WorkerLease,
} from "./workflowCheckpoint.service";
import {
  assertNoForbiddenKeysOrLiveObjects,
  type WorkflowCheckpointPayload,
} from "./workflowCheckpoint.schema";
const { AIJob } = require("../../models");

export const WorkflowDispatchInputSchema = z
  .object({
    idea: ContentIdeaSchema,
    contentBrief: ContentBriefSchema,
    outline: ContentOutlineSchema.refine(
      (o) => o.title.trim().length > 0 && o.sections.length >= 1 && o.sections.length <= 50,
      "outline must have a non-empty title and 1..50 sections"
    ).optional(),
    additionalInstructions: z.string().max(4000).optional(),
    enableResearch: z.boolean().optional(),
    researchQuery: z.string().trim().max(400).optional(),
    enableFactCheck: z.boolean().optional(),
    enableAEO: z.boolean().optional(),
    enableEditorPass: z.boolean().optional(),
    locale: z.enum(["en", "vi"]).default("en"),
    articleId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
    brandVoiceId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
    model: z.string().trim().max(80).optional(),
  })
  .strict();

export type WorkflowDispatchInput = z.infer<typeof WorkflowDispatchInputSchema>;

function deriveSlugFromTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function deriveDescriptionFromText(markdown: string, intro?: string): string {
  const source = intro && intro.trim() ? intro : markdown;
  return source
    .replace(/#{1,6}\s+/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/\n+/g, " ")
    .trim()
    .slice(0, 160);
}

function reconstructCompletedResult(
  input: WorkflowDispatchInput,
  checkpoint: WorkflowCheckpointPayload
): ContentGenerationResult | null {
  const outline = checkpoint.stages.outline;
  const writer = checkpoint.stages.writer;
  if (!outline || !writer) {
    return null;
  }
  const keywords = input.idea.keywords ?? [];
  const markdown = writer.markdown;
  const estimatedReadingTime =
    writer.estimatedReadingTime ?? Math.max(1, Math.ceil(markdown.split(/\s+/).length / 225));

  return {
    title: outline.title,
    slug: deriveSlugFromTitle(outline.title),
    description: deriveDescriptionFromText(markdown, outline.introduction),
    category: input.contentBrief.category || input.idea.category || "general",
    tags: keywords.slice(0, 8),
    keywords,
    html: writer.html ?? "",
    markdown,
    blocks: (writer.blocks ?? []) as unknown as ArticleBlock[],
    wordCount: markdown.split(/\s+/).filter(Boolean).length,
    estimatedReadingTime,
    imageSuggestions: writer.imageSuggestions ?? [],
    visualSuggestions: writer.visualSuggestions ?? [],
    outline,
    ...(checkpoint.stages.research !== undefined && { researchReport: checkpoint.stages.research }),
    ...(checkpoint.stages.factCheck !== undefined && {
      factCheckReport: checkpoint.stages.factCheck,
      reviewRequired: checkpoint.stages.factCheck.reviewRequired,
    }),
    ...(checkpoint.stages.aeo !== undefined && { aeoReport: checkpoint.stages.aeo }),
    requestId: checkpoint.meta.requestId,
    published: false,
  } as ContentGenerationResult;
}

export class WorkflowJobProcessor {
  private readonly model: any;
  private readonly checkpointService: WorkflowCheckpointService;
  private readonly orchestrator: ContentGenerationOrchestrator;
  private readonly resolveBrandVoiceFn: typeof BrandVoiceService.resolveExplicitBrandVoice;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeExecutions = new Map<
    string,
    { promise: Promise<unknown>; lease: WorkerLease }
  >();
  private isShuttingDown = false;

  private logWorkflowEvent(
    event: string,
    fields: Record<string, string | number | boolean | null | undefined>
  ): void {
    try {
      console.log(
        `[AIWorkflow] ${JSON.stringify({
          timestamp: new Date().toISOString(),
          event,
          ...fields,
        })}`
      );
    } catch {
      // Telemetry logging must never interrupt workflow execution
    }
  }

  constructor(deps: {
    aiJobModel?: any;
    checkpointService?: WorkflowCheckpointService;
    orchestrator?: ContentGenerationOrchestrator;
    resolveBrandVoice?: typeof BrandVoiceService.resolveExplicitBrandVoice;
  } = {}) {
    this.model = deps.aiJobModel ?? AIJob;
    this.checkpointService = deps.checkpointService ?? new WorkflowCheckpointService(this.model);
    this.orchestrator = deps.orchestrator ?? contentGenerationOrchestrator;
    this.resolveBrandVoiceFn =
      deps.resolveBrandVoice ?? BrandVoiceService.resolveExplicitBrandVoice.bind(BrandVoiceService);
  }

  /**
   * Verifies that an AIJob has a registered execution handler and valid persisted
   * `workflowInput` BEFORE claiming any worker lease.
   */
  public canDispatchJob(
    job: any
  ): { ok: true; input: WorkflowDispatchInput } | { ok: false; reason: string } {
    if (!job || job.workflowType !== "content_generation") {
      return {
        ok: false,
        reason: `Unsupported or missing workflowType "${job?.workflowType ?? "null"}"; job cannot be dispatched.`,
      };
    }
    if (!job.workflowInput || typeof job.workflowInput !== "object") {
      return {
        ok: false,
        reason: "Workflow job has no persisted workflowInput and cannot be dispatched safely.",
      };
    }
    try {
      assertNoForbiddenKeysOrLiveObjects(job.workflowInput, "workflowInput");
    } catch (err: any) {
      return {
        ok: false,
        reason: err?.message || "Workflow input failed safety check.",
      };
    }
    const parsed = WorkflowDispatchInputSchema.safeParse(job.workflowInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        ok: false,
        reason: `Invalid persisted workflowInput (${issue?.path?.join(".") || "workflowInput"}): ${issue?.message || "schema mismatch"}`,
      };
    }
    return { ok: true, input: parsed.data };
  }

  /**
   * Creates (or replays) a checkpoint-backed Sprint 4 content generation AIJob,
   * claims a worker lease atomically, and executes all enabled stages.
   */
  public async executeWorkflowJob(params: {
    verifiedUserId: string;
    rawInput: unknown;
    resolvedBrandVoice?: unknown;
    forceNew?: boolean;
    leaseTimeoutMs?: number;
    maxAttempts?: number;
    signal?: AbortSignal;
  }): Promise<{ job: any; result: ContentGenerationResult; isReplayed: boolean }> {
    if (this.isShuttingDown) {
      const err = new Error(
        "Server is shutting down and not accepting new workflow jobs. Please retry shortly."
      ) as Error & { status: number; code: string; retryAfterSeconds: number };
      err.status = 503;
      err.code = "SERVICE_SHUTTING_DOWN";
      err.retryAfterSeconds = 5;
      throw err;
    }

    if (!params.verifiedUserId || typeof params.verifiedUserId !== "string") {
      const err = new Error("Verified userId is required.") as Error & { status: number; code: string };
      err.status = 401;
      err.code = "UNAUTHORIZED";
      throw err;
    }

    const parsedInput = WorkflowDispatchInputSchema.safeParse(params.rawInput);
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      const err = new Error(
        `Invalid workflow input (${issue?.path?.join(".") || "input"}): ${issue?.message || "invalid"}`
      ) as Error & { status: number; code: string };
      err.status = 400;
      err.code = "VALIDATION_ERROR";
      throw err;
    }

    const validated = parsedInput.data;
    const fpKey = JSON.stringify({
      ideaId: validated.idea.id,
      ideaTitle: validated.idea.title,
      outlineTitle: validated.outline?.title ?? "",
      outlineSections: validated.outline?.sections.length ?? 0,
      enableResearch: Boolean(validated.enableResearch),
      researchQuery: validated.researchQuery ?? "",
      enableFactCheck: Boolean(validated.enableFactCheck),
      enableAEO: Boolean(validated.enableAEO),
      enableEditorPass: Boolean(validated.enableEditorPass),
      brandVoiceId: validated.brandVoiceId ?? "",
      articleId: validated.articleId ?? "",
      model: validated.model ?? "",
    });
    const inputFingerprint = computeWorkflowFingerprint({
      userId: params.verifiedUserId,
      workflowType: "content_generation",
      key: fpKey,
      locale: validated.locale,
    });

    const { job, isExisting } = await this.checkpointService.createOrFindWorkflowJob({
      userId: params.verifiedUserId,
      workflowType: "content_generation",
      capability: "content_studio_article",
      inputFingerprint,
      ...(validated.articleId !== undefined && { articleId: validated.articleId }),
      workflowInput: validated as unknown as Record<string, unknown>,
      ...(params.maxAttempts !== undefined && { maxAttempts: params.maxAttempts }),
      ...(params.forceNew !== undefined && { forceNew: params.forceNew }),
    });

    if (isExisting && job.status === "completed" && !params.forceNew) {
      const restored = this.checkpointService.restoreValidatedCheckpoint(job);
      const replayed = restored ? reconstructCompletedResult(validated, restored) : null;
      if (replayed) {
        return { job, result: replayed, isReplayed: true };
      }
    }

    const workerId = `wf_exec_${crypto.randomBytes(4).toString("hex")}`;
    const claimed = await this.checkpointService.claimJobForExecution(
      String(job._id),
      workerId,
      undefined,
      params.leaseTimeoutMs
    );
    if (!claimed) {
      throw new JobRecoveryError(
        409,
        "JOB_ALREADY_CLAIMED",
        "Workflow job is already being processed by another active execution."
      );
    }

    const restoredCheckpoint = this.checkpointService.restoreValidatedCheckpoint(claimed.job);
    const { finalJob, result } = await this.runUnderLease({
      claimedJob: claimed.job,
      lease: claimed.lease,
      restoredCheckpoint,
      input: validated,
      verifiedUserId: params.verifiedUserId,
      ...(params.resolvedBrandVoice !== undefined && { preResolvedBrandVoice: params.resolvedBrandVoice }),
      ...(params.signal !== undefined && { signal: params.signal }),
    });

    return { job: finalJob, result, isReplayed: false };
  }

  /**
   * Reconstructs the safe client-facing ContentGenerationResult for an already
   * completed AIJob (used by GET /ai/v1/jobs/:jobId polling).
   */
  public getCompletedJobResult(job: any): ContentGenerationResult | null {
    if (!job || job.status !== "completed") {
      return null;
    }
    const dispatch = this.canDispatchJob(job);
    if (!dispatch.ok) {
      return null;
    }
    const checkpoint = this.checkpointService.restoreValidatedCheckpoint(job);
    if (!checkpoint) {
      return null;
    }
    return reconstructCompletedResult(dispatch.input, checkpoint);
  }

  /**
   * Non-blocking (202 Accepted) entry point for long-running Sprint 4 pipelines.
   * Creates/claims the AIJob synchronously, launches execution in the background
   * detached from HTTP socket close (immune to Cloudflare 524 / Nginx 504),
   * and immediately returns the job handle for GET /ai/v1/jobs/:jobId polling.
   */
  public async enqueueWorkflowJob(params: {
    verifiedUserId: string;
    rawInput: unknown;
    resolvedBrandVoice?: unknown;
    forceNew?: boolean;
    leaseTimeoutMs?: number;
    maxAttempts?: number;
  }): Promise<{
    job: any;
    result: ContentGenerationResult | null;
    isReplayed: boolean;
    dispatchStatus: "completed" | "accepted" | "processing";
  }> {
    if (this.isShuttingDown) {
      const err = new Error(
        "Server is shutting down and not accepting new workflow jobs. Please retry shortly."
      ) as Error & { status: number; code: string; retryAfterSeconds: number };
      err.status = 503;
      err.code = "SERVICE_SHUTTING_DOWN";
      err.retryAfterSeconds = 5;
      throw err;
    }

    if (!params.verifiedUserId || typeof params.verifiedUserId !== "string") {
      const err = new Error("Verified userId is required.") as Error & { status: number; code: string };
      err.status = 401;
      err.code = "UNAUTHORIZED";
      throw err;
    }

    const parsedInput = WorkflowDispatchInputSchema.safeParse(params.rawInput);
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      const err = new Error(
        `Invalid workflow input (${issue?.path?.join(".") || "input"}): ${issue?.message || "invalid"}`
      ) as Error & { status: number; code: string };
      err.status = 400;
      err.code = "VALIDATION_ERROR";
      throw err;
    }

    const validated = parsedInput.data;
    const fpKey = JSON.stringify({
      ideaId: validated.idea.id,
      ideaTitle: validated.idea.title,
      outlineTitle: validated.outline?.title ?? "",
      outlineSections: validated.outline?.sections.length ?? 0,
      enableResearch: Boolean(validated.enableResearch),
      researchQuery: validated.researchQuery ?? "",
      enableFactCheck: Boolean(validated.enableFactCheck),
      enableAEO: Boolean(validated.enableAEO),
      enableEditorPass: Boolean(validated.enableEditorPass),
      brandVoiceId: validated.brandVoiceId ?? "",
      articleId: validated.articleId ?? "",
      model: validated.model ?? "",
    });
    const inputFingerprint = computeWorkflowFingerprint({
      userId: params.verifiedUserId,
      workflowType: "content_generation",
      key: fpKey,
      locale: validated.locale,
    });

    const { job, isExisting } = await this.checkpointService.createOrFindWorkflowJob({
      userId: params.verifiedUserId,
      workflowType: "content_generation",
      capability: "content_studio_article",
      inputFingerprint,
      ...(validated.articleId !== undefined && { articleId: validated.articleId }),
      workflowInput: validated as unknown as Record<string, unknown>,
      ...(params.maxAttempts !== undefined && { maxAttempts: params.maxAttempts }),
      ...(params.forceNew !== undefined && { forceNew: params.forceNew }),
    });

    if (isExisting && job.status === "completed" && !params.forceNew) {
      const restored = this.checkpointService.restoreValidatedCheckpoint(job);
      const replayed = restored ? reconstructCompletedResult(validated, restored) : null;
      if (replayed) {
        return { job, result: replayed, isReplayed: true, dispatchStatus: "completed" };
      }
    }

    const workerId = `wf_exec_${crypto.randomBytes(4).toString("hex")}`;
    const claimed = await this.checkpointService.claimJobForExecution(
      String(job._id),
      workerId,
      undefined,
      params.leaseTimeoutMs
    );
    if (!claimed) {
      // Already actively executing under another worker lease — let caller poll it
      return { job, result: null, isReplayed: false, dispatchStatus: "processing" };
    }

    const restoredCheckpoint = this.checkpointService.restoreValidatedCheckpoint(claimed.job);
    // Fire-and-forget background execution tracked by activeExecutions & graceful shutdown
    void this.runUnderLease({
      claimedJob: claimed.job,
      lease: claimed.lease,
      restoredCheckpoint,
      input: validated,
      verifiedUserId: params.verifiedUserId,
      ...(params.resolvedBrandVoice !== undefined && {
        preResolvedBrandVoice: params.resolvedBrandVoice,
      }),
    }).catch((bgErr: any) => {
      console.error(
        `[WorkflowJobProcessor] Background job ${String(claimed.job._id)} failed: ${bgErr?.message || "unknown error"}`
      );
    });

    return { job: claimed.job, result: null, isReplayed: false, dispatchStatus: "accepted" };
  }

  /**
   * Resumes and dispatches an interrupted or failed workflow AIJob.
   *
   * Critical Lease Guarantee:
   * Verifies ownership, terminal/retry state, AND `canDispatchJob()` BEFORE
   * claiming the lease so non-dispatchable jobs NEVER transition to `processing`.
   */
  public async resumeAndDispatchJob(params: {
    jobId: string;
    actorUserId: string;
    isAdmin?: boolean;
    workerId?: string;
    lockToken?: string;
    leaseTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ job: any; result: ContentGenerationResult }> {
    if (this.isShuttingDown) {
      throw new JobRecoveryError(
        503,
        "SERVICE_SHUTTING_DOWN",
        "Server is shutting down and cannot resume workflow jobs right now. Please retry shortly."
      );
    }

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
      throw new JobRecoveryError(
        409,
        "JOB_NOT_RECOVERABLE",
        "Job failed with a permanent error and is not recoverable."
      );
    }
    const attempts = typeof existing.attempts === "number" ? existing.attempts : 0;
    const maxAttempts = typeof existing.maxAttempts === "number" ? existing.maxAttempts : 3;
    if (attempts >= maxAttempts) {
      throw new JobRecoveryError(409, "RETRY_EXHAUSTED", "Job has reached its maximum retry attempts.");
    }

    // Verify real dispatch path & valid workflowInput BEFORE claiming lease
    const dispatchCheck = this.canDispatchJob(existing);
    if (!dispatchCheck.ok) {
      throw new JobRecoveryError(422, "JOB_NOT_DISPATCHABLE", dispatchCheck.reason);
    }

    const workerId = params.workerId || `wf_resume_${crypto.randomBytes(4).toString("hex")}`;
    const claimed = await this.checkpointService.resumeJob({
      jobId: params.jobId,
      actorUserId: params.actorUserId,
      ...(params.isAdmin !== undefined && { isAdmin: params.isAdmin }),
      workerId,
      ...(params.lockToken !== undefined && { lockToken: params.lockToken }),
      ...(params.leaseTimeoutMs !== undefined && { leaseTimeoutMs: params.leaseTimeoutMs }),
    });

    const jobOwnerUserId = String(claimed.job.user);
    const { finalJob, result } = await this.runUnderLease({
      claimedJob: claimed.job,
      lease: claimed.lease,
      restoredCheckpoint: claimed.checkpoint,
      input: dispatchCheck.input,
      verifiedUserId: jobOwnerUserId,
      ...(params.signal !== undefined && { signal: params.signal }),
    });

    return { job: finalJob, result };
  }

  /**
   * Cancels a workflow job in MongoDB AND aborts any active in-process execution signal.
   */
  public async cancelJob(jobId: string, reason = "Cancelled by user"): Promise<any> {
    const active = this.activeControllers.get(String(jobId));
    if (active) {
      try {
        active.abort(new Error(reason));
      } catch {
        // Ignore abort errors
      }
    }
    this.logWorkflowEvent("workflow_cancel_requested", {
      jobId: String(jobId),
      inProcessActive: Boolean(active),
    });
    return await this.checkpointService.cancelJob(jobId, reason);
  }

  public isActivelyRunningInProcess(jobId: string): boolean {
    return this.activeControllers.has(String(jobId));
  }

  public getOperationalStats(): {
    activeCount: number;
    activeJobIds: string[];
    shuttingDown: boolean;
  } {
    return {
      activeCount: this.activeExecutions.size,
      activeJobIds: Array.from(this.activeExecutions.keys()),
      shuttingDown: this.isShuttingDown,
    };
  }

  /**
   * Gracefully shuts down active in-process workflow executions within a bounded
   * deadline, aborting remaining AbortControllers and releasing held MongoDB
   * leases so interrupted jobs can be resumed immediately after restart.
   */
  public async shutdown(timeoutMs = 10000): Promise<{
    abortedCount: number;
    leasesReleased: number;
  }> {
    this.isShuttingDown = true;
    const startedAt = Date.now();
    const activeEntries = Array.from(this.activeExecutions.entries());

    if (activeEntries.length === 0) {
      return { abortedCount: 0, leasesReleased: 0 };
    }

    this.logWorkflowEvent("workflow_shutdown_started", {
      activeCount: activeEntries.length,
      timeoutMs,
    });

    // Abort all active in-process executions with tagged shutdown reason so
    // interrupted workflows release their lease to `pending` (resumable)
    // instead of transitioning to terminal `cancelled`.
    let abortedCount = 0;
    const shutdownReason = Object.assign(new Error("Server shutting down"), {
      code: "INTERRUPTED_BY_SHUTDOWN",
    });
    for (const [jobId, controller] of this.activeControllers.entries()) {
      try {
        if (!controller.signal.aborted) {
          controller.abort(shutdownReason);
          abortedCount++;
        }
      } catch {
        // Ignore abort errors
      }
      this.logWorkflowEvent("workflow_shutdown_abort_sent", { jobId });
    }

    // Wait boundedly for in-flight promises to unwind (keep timer ref'd until cleared in finally
    // so Node.js never exits before lease release completes)
    const boundedWaitMs = Math.max(50, Math.min(timeoutMs, 10000));
    let timerHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timerHandle = setTimeout(resolve, boundedWaitMs);
    });
    try {
      await Promise.race([
        Promise.allSettled(activeEntries.map(([, entry]) => entry.promise)),
        timeoutPromise,
      ]);
    } finally {
      if (timerHandle) clearTimeout(timerHandle);
    }

    // Release any leases still held by interrupted workflows (e.g., slow provider
    // calls that did not unwind before boundedWaitMs) while DB is available
    let leasesReleased = 0;
    const canTouchDb = this.model !== AIJob || mongoose.connection.readyState === 1;
    if (canTouchDb) {
      for (const [jobId, entry] of activeEntries) {
        try {
          const released = await this.checkpointService.releaseLeaseForShutdown(
            entry.lease,
            "Workflow interrupted by graceful server shutdown"
          );
          if (released) {
            leasesReleased++;
          }
        } catch {
          // Non-fatal: expired lease recovery will still reclaim if DB already closed
        }
        this.activeExecutions.delete(jobId);
        this.activeControllers.delete(jobId);
      }
    }

    this.logWorkflowEvent("workflow_shutdown_completed", {
      abortedCount,
      leasesReleased,
      durationMs: Date.now() - startedAt,
    });

    return { abortedCount, leasesReleased };
  }

  private async runUnderLease(params: {
    claimedJob: any;
    lease: WorkerLease;
    restoredCheckpoint: WorkflowCheckpointPayload | null;
    input: WorkflowDispatchInput;
    verifiedUserId: string;
    preResolvedBrandVoice?: unknown;
    signal?: AbortSignal;
  }): Promise<{ finalJob: any; result: ContentGenerationResult }> {
    const { claimedJob, lease, restoredCheckpoint, input, verifiedUserId, signal } = params;
    const jobAbort = new AbortController();
    this.activeControllers.set(lease.jobId, jobAbort);
    const startedAt = Date.now();
    this.logWorkflowEvent(restoredCheckpoint ? "workflow_resumed" : "workflow_started", {
      jobId: lease.jobId,
      workerId: lease.workerId,
      locale: input.locale,
      restoredStage: restoredCheckpoint?.stage ?? null,
      enableResearch: Boolean(input.enableResearch),
      enableFactCheck: Boolean(input.enableFactCheck),
      enableAEO: Boolean(input.enableAEO),
      enableEditorPass: Boolean(input.enableEditorPass),
    });

    const onExternalAbort = () => {
      if (!jobAbort.signal.aborted) {
        jobAbort.abort(signal?.reason || new Error("Request aborted"));
      }
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const executionPromise = (async () => {
      const resolvedBrandVoice =
        params.preResolvedBrandVoice !== undefined
          ? params.preResolvedBrandVoice
          : input.brandVoiceId
            ? await this.resolveBrandVoiceFn({
                userId: verifiedUserId,
                brandVoiceId: input.brandVoiceId,
              })
            : undefined;

      const execCtx = createExecutionContext({
        verifiedUserId,
        ...(input.articleId !== undefined && { articleId: input.articleId }),
        locale: input.locale,
        featureId: "content_studio_article",
        workflowId: lease.jobId,
        ...(resolvedBrandVoice !== undefined && { brandVoice: resolvedBrandVoice as any }),
        ...(input.brandVoiceId !== undefined && { brandVoiceId: input.brandVoiceId }),
        signal: jobAbort.signal,
      });

      const result = await this.orchestrator.generateFromBriefWithCheckpoints(
        {
          idea: input.idea,
          contentBrief: input.contentBrief,
          ...(input.outline !== undefined && { outline: input.outline }),
          ...(input.additionalInstructions !== undefined && {
            additionalInstructions: input.additionalInstructions,
          }),
          ...(input.enableResearch !== undefined && { enableResearch: input.enableResearch }),
          ...(input.researchQuery !== undefined && { researchQuery: input.researchQuery }),
          ...(input.enableFactCheck !== undefined && { enableFactCheck: input.enableFactCheck }),
          ...(input.enableAEO !== undefined && { enableAEO: input.enableAEO }),
          ...(input.enableEditorPass !== undefined && { enableEditorPass: input.enableEditorPass }),
          ...(input.model !== undefined && { modelOverride: input.model }),
        },
        execCtx,
        {
          lease,
          restoredCheckpoint,
          checkpointService: this.checkpointService,
          attempts: typeof claimedJob.attempts === "number" ? claimedJob.attempts : 1,
          maxAttempts: typeof claimedJob.maxAttempts === "number" ? claimedJob.maxAttempts : 3,
        }
      );

      const finalJob = (await this.model.findById(lease.jobId)) ?? claimedJob;
      this.logWorkflowEvent("workflow_completed", {
        jobId: lease.jobId,
        requestId: execCtx.requestId,
        featureId: execCtx.featureId,
        durationMs: Date.now() - startedAt,
        hasResearch: Boolean(result.researchReport),
        hasFactCheck: Boolean(result.factCheckReport),
        hasAEO: Boolean(result.aeoReport),
        reviewRequired: Boolean(result.reviewRequired),
      });
      return { finalJob, result };
    })();

    this.activeExecutions.set(lease.jobId, { promise: executionPromise, lease });

    try {
      return await executionPromise;
    } catch (err: any) {
      this.logWorkflowEvent("workflow_failed", {
        jobId: lease.jobId,
        durationMs: Date.now() - startedAt,
        errorCode: err?.code || "WORKFLOW_ERROR",
        status: typeof err?.status === "number" ? err.status : err?.statusCode ?? 500,
        aborted: jobAbort.signal.aborted,
      });
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onExternalAbort);
      }
      this.activeExecutions.delete(lease.jobId);
      this.activeControllers.delete(lease.jobId);
    }
  }
}

export const workflowJobProcessor = new WorkflowJobProcessor();
