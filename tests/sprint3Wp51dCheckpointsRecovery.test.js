/**
 * Sprint 3 WP5.1D — Persistent AIJob Checkpoints & Workflow Recovery Test Suite
 *
 * Covers:
 *   - Checkpoint schema validation, version checks, 256 KB size cap, sensitive key
 *     & live AbortSignal rejection, monotonic checkpointSeq, stale worker rejection
 *   - Crash/transient-failure recovery skipping completed Outline / Planner / Writer
 *     stages (zero repeated completed-stage LLM calls)
 *   - Duplicate queue delivery idempotency, concurrent resume race safety, expired
 *     worker lease recovery, and stale-worker protection
 *   - Explicit cancellation, AbortSignal between stages, permanent vs transient
 *     error classification, and terminal-only retention cleanup
 *   - Owner/admin authorization, safe status view (zero internal checkpoint leaks),
 *     and human-approval invariant (`published: false`, `requiresHumanApproval: true`)
 *
 * Run:
 *   node -r ts-node/register tests/sprint3Wp51dCheckpointsRecovery.test.js
 */

const assert = require("assert");
const mongoose = require("mongoose");
const {
  CHECKPOINT_SCHEMA_VERSION,
  MAX_CHECKPOINT_BYTES,
  CheckpointIntegrityError,
  InvalidJobTransitionError,
  assertValidJobTransition,
  validateCheckpointPayload,
  toSafeJobStatusView,
  WorkflowCheckpointService,
  StaleWorkerError,
  JobRecoveryError,
  computeWorkflowFingerprint,
  ContentGenerationOrchestrator,
} = require("../ai/workflow");
const { createExecutionContext } = require("../ai/agent/canonical");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error("    ", err && err.stack ? err.stack : err);
  }
}

const USER_A = new mongoose.Types.ObjectId().toString();
const USER_B = new mongoose.Types.ObjectId().toString();
const ADMIN_ID = new mongoose.Types.ObjectId().toString();
const POST_A = new mongoose.Types.ObjectId().toString();

const SAMPLE_IDEA = {
  id: "idea-51d",
  title: "Durable Workflow Checkpoints in MongoDB",
  hook: "Resume long-running AI pipelines without repeating completed stages.",
  contentType: "guide",
  category: "Backend",
  targetAudience: "Backend Engineers",
  difficulty: "intermediate",
  searchIntent: "informational",
  keywords: ["MongoDB", "Checkpoints", "AIJob"],
};

const SAMPLE_BRIEF = {
  targetAudience: ["Backend Engineers"],
  tone: "Technical",
  length: "Medium — 1,500–2,500 words",
  category: "Backend",
  objective: "Educate",
};

const SAMPLE_OUTLINE = {
  title: "Durable Workflow Checkpoints in MongoDB",
  introduction: "Why durable checkpoints save tokens and prevent partial loss.",
  sections: [
    { id: "s1", heading: "Atomic Lease Ownership", purpose: "Prevent split-brain.", keyPoints: ["Fencing tokens"] },
    { id: "s2", heading: "Compare-and-Set Checkpoints", purpose: "Block stale writes.", keyPoints: ["Monotonic seq"] },
  ],
  conclusion: "Atomic compare-and-set makes MongoDB checkpoints safe and simple.",
  faq: [],
};

/**
 * In-memory atomic AIJob store faithfully emulating MongoDB filter matching,
 * `$set` (including dotted paths), `$inc`, `$in`, `$ne`, `$lte`, and `$or`.
 */
function createInMemoryAIJobModel() {
  const docs = new Map();

  function matchesCondition(val, cond) {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ("$in" in cond) return cond.$in.includes(val);
      if ("$ne" in cond) return val !== cond.$ne;
      if ("$lte" in cond) return val != null && new Date(val).getTime() <= new Date(cond.$lte).getTime();
    }
    if (val instanceof Date && cond instanceof Date) return val.getTime() === cond.getTime();
    return String(val) === String(cond) || val === cond;
  }

  function matchesFilter(doc, filter) {
    for (const [k, v] of Object.entries(filter)) {
      if (k === "$or") {
        if (!v.some((sub) => matchesFilter(doc, sub))) return false;
      } else if (!matchesCondition(doc[k], v)) {
        return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.includes(".")) {
          const [parent, child] = k.split(".");
          if (!doc[parent] || typeof doc[parent] !== "object") doc[parent] = {};
          doc[parent][child] = v;
        } else {
          doc[k] = v;
        }
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
    doc.updatedAt = new Date();
  }

  return {
    _docs: docs,
    async create(data) {
      const _id = new mongoose.Types.ObjectId().toString();
      const doc = { _id, createdAt: new Date(), updatedAt: new Date(), ...data };
      docs.set(_id, doc);
      return { ...doc };
    },
    async findById(id) {
      const doc = docs.get(String(id));
      return doc ? { ...doc } : null;
    },
    async findOne(filter) {
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) return { ...doc };
      }
      return null;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) {
          applyUpdate(doc, update);
          return { ...doc };
        }
      }
      return null;
    },
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const doc of docs.values()) {
        if (matchesFilter(doc, filter)) {
          applyUpdate(doc, update);
          modifiedCount++;
        }
      }
      return { modifiedCount };
    },
  };
}

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 3 WP5.1D — CHECKPOINTS & WORKFLOW RECOVERY TEST SUITE");
  console.log("=========================================================================");

  // ── 1. Checkpoint Validation, Size Cap, Sensitive Keys & State Machine ───

  await test("1. validateCheckpointPayload rejects forbidden secrets, live AbortSignal, bad versions, published:true, and >256KB payloads", () => {
    const baseValid = {
      version: CHECKPOINT_SCHEMA_VERSION,
      workflowType: "content_generation",
      stage: "outline",
      seq: 1,
      savedAt: new Date().toISOString(),
      published: false,
      requiresHumanApproval: true,
      meta: { requestId: "req-1", locale: "en" },
      stages: { outline: SAMPLE_OUTLINE },
    };
    assert.ok(validateCheckpointPayload(baseValid));

    // Forbidden secret key
    assert.throws(
      () => validateCheckpointPayload({ ...baseValid, stages: { smartPublish: { apiKey: "AIzaSecret" } } }),
      CheckpointIntegrityError
    );

    // Live AbortSignal
    const ac = new AbortController();
    assert.throws(
      () => validateCheckpointPayload({ ...baseValid, stages: { smartPublish: { abort: ac.signal } } }),
      CheckpointIntegrityError
    );

    // Incompatible version
    assert.throws(
      () => validateCheckpointPayload({ ...baseValid, version: 99 }),
      CheckpointIntegrityError
    );

    // published: true forbidden
    assert.throws(
      () => validateCheckpointPayload({ ...baseValid, published: true }),
      CheckpointIntegrityError
    );

    // >256KB payload rejected
    const huge = "x".repeat(MAX_CHECKPOINT_BYTES + 1024);
    assert.throws(
      () => validateCheckpointPayload({ ...baseValid, stages: { smartPublish: { blob: huge } } }),
      CheckpointIntegrityError
    );

    // State machine: cancelled & completed are strictly terminal
    assert.throws(() => assertValidJobTransition("cancelled", "processing"), InvalidJobTransitionError);
    assert.throws(() => assertValidJobTransition("completed", "pending"), InvalidJobTransitionError);
  });

  // ── 2. Brief Flow Recovery — Never Repeats Completed Outline Stage ────────

  await test("2. Brief workflow persists Outline checkpoint; after transient Writer 503 failure, resume skips OutlineAgent (zero duplicate calls) and completes unpublished", async () => {
    const model = createInMemoryAIJobModel();
    const svc = new WorkflowCheckpointService(model);

    let outlineCalls = 0;
    let writerCalls = 0;
    let failWriterOnce = true;

    const mockOutline = {
      execute: async () => {
        outlineCalls++;
        return { success: true, data: SAMPLE_OUTLINE, executionTimeMs: 5, estimatedCost: 0 };
      },
    };
    const mockWriter = {
      execute: async () => {
        writerCalls++;
        if (failWriterOnce) {
          failWriterOnce = false;
          const err = new Error("Upstream 503 temporary outage");
          err.status = 503;
          throw err;
        }
        return {
          success: true,
          data: {
            markdown: "# Durable Workflow Checkpoints\n## Atomic Lease Ownership\nBody",
            html: "<h1>Durable Workflow Checkpoints</h1><p>Body</p>",
            blocks: [{ id: "b1", type: "paragraph", content: "Body" }],
            wordCount: 300,
            estimatedReadingTime: 2,
            visualSuggestions: [],
            imageSuggestions: [],
          },
          executionTimeMs: 10,
          estimatedCost: 0.001,
        };
      },
    };

    const orchestrator = new ContentGenerationOrchestrator({
      outlineAgent: mockOutline,
      writerAgent: mockWriter,
    });

    const fp = computeWorkflowFingerprint({ userId: USER_A, workflowType: "content_generation", key: SAMPLE_IDEA.id, locale: "en" });
    const { job } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "content_studio_article",
      inputFingerprint: fp,
    });

    // Run 1: Outline succeeds & checkpoints; Writer fails with 503 -> job becomes retryable `pending`
    const claimed1 = await svc.claimJobForExecution(job._id, "worker-1", "tok-1");
    const ctx1 = createExecutionContext({ verifiedUserId: USER_A, locale: "en" });
    await assert.rejects(
      () =>
        orchestrator.generateFromBriefWithCheckpoints(
          { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF },
          ctx1,
          { lease: claimed1.lease, checkpointService: svc, attempts: 1, maxAttempts: 3 }
        ),
      /503/
    );

    const afterFail = await model.findById(job._id);
    assert.strictEqual(afterFail.status, "pending");
    assert.strictEqual(afterFail.currentStage, "outline");
    assert.strictEqual(afterFail.checkpointSeq, 1);
    assert.strictEqual(outlineCalls, 1);
    assert.strictEqual(writerCalls, 1);

    // Run 2: Resume via WorkflowCheckpointService -> OutlineAgent MUST NOT run again!
    const resumed = await svc.resumeJob({ jobId: job._id, actorUserId: USER_A, workerId: "worker-2", lockToken: "tok-2" });
    assert.ok(resumed.checkpoint && resumed.checkpoint.stages.outline);

    const finalRes = await orchestrator.generateFromBriefWithCheckpoints(
      { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF },
      createExecutionContext({ verifiedUserId: USER_A, locale: "en" }),
      { lease: resumed.lease, restoredCheckpoint: resumed.checkpoint, checkpointService: svc, attempts: 2, maxAttempts: 3 }
    );

    assert.strictEqual(outlineCalls, 1, "Completed Outline stage must NOT be re-invoked on resume");
    assert.strictEqual(writerCalls, 2, "Only incomplete Writer stage should run on resume");
    assert.strictEqual(finalRes.published, false, "Recovered draft must remain unpublished");

    const completedJob = await model.findById(job._id);
    assert.strictEqual(completedJob.status, "completed");
    assert.strictEqual(completedJob.currentStage, "draft_ready");
  });

  // ── 3. Duplicate Delivery, Expired Lease Recovery & Stale Worker Rejection ─

  await test("3. Duplicate queue delivery is idempotent; expired lease is reclaimed; stale worker checkpoint write is rejected", async () => {
    const model = createInMemoryAIJobModel();
    const svc = new WorkflowCheckpointService(model);
    const fp = computeWorkflowFingerprint({ userId: USER_A, workflowType: "content_generation", key: "topic-dup", locale: "en" });

    const first = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: fp,
    });
    const duplicate = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: fp,
    });
    assert.strictEqual(duplicate.isExisting, true);
    assert.strictEqual(duplicate.job._id, first.job._id);

    // Worker 1 claims job
    const w1 = await svc.claimJobForExecution(first.job._id, "worker-1", "tok-w1");
    assert.ok(w1);

    // Concurrent claim by Worker 2 while Worker 1 lease is still fresh MUST return null
    const blockedW2 = await svc.claimJobForExecution(first.job._id, "worker-2", "tok-w2", 60_000);
    assert.strictEqual(blockedW2, null, "Active lease must block concurrent claim");

    // Simulate Worker 1 lease expiration (backdate lockedAt)
    model._docs.get(first.job._id).lockedAt = new Date(Date.now() - 10 * 60 * 1000);

    // Worker 2 reclaims expired lease
    const w2 = await svc.claimJobForExecution(first.job._id, "worker-2", "tok-w2", 5 * 60 * 1000);
    assert.ok(w2);
    assert.strictEqual(w2.job.lockedBy, "worker-2");

    // Stale Worker 1 attempts to write a checkpoint -> MUST fail with StaleWorkerError
    await assert.rejects(
      () =>
        svc.saveStageCheckpoint(w1.lease, {
          workflowType: "content_generation",
          stage: "outline",
          stages: { outline: SAMPLE_OUTLINE },
          meta: { requestId: "req-stale", locale: "en" },
        }),
      StaleWorkerError
    );

    // Active Worker 2 succeeds
    const saved = await svc.saveStageCheckpoint(w2.lease, {
      workflowType: "content_generation",
      stage: "outline",
      stages: { outline: SAMPLE_OUTLINE },
      meta: { requestId: "req-w2", locale: "en" },
    });
    assert.strictEqual(saved.checkpoint.seq, 1);

    // Stale Worker 1 attempting completeJob MUST also fail
    await assert.rejects(() => svc.completeJob(w1.lease), StaleWorkerError);
  });

  // ── 4. Cancellation, Permanent Error & Terminal-Only Cleanup ──────────────

  await test("4. Cancelled jobs cannot be resumed; permanent errors are non-recoverable; cleanup never touches processing jobs", async () => {
    const model = createInMemoryAIJobModel();
    const svc = new WorkflowCheckpointService(model);

    // Cancelled job cannot be resumed
    const { job: jCancel } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: "fp-cancel",
    });
    await svc.cancelJob(jCancel._id, "User stopped generation");
    await assert.rejects(
      () => svc.resumeJob({ jobId: jCancel._id, actorUserId: USER_A, workerId: "w1" }),
      (err) => err instanceof JobRecoveryError && err.code === "JOB_CANCELLED"
    );

    // Permanent 400 error transitions to non-recoverable `failed`
    const { job: jPerm } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: "fp-perm",
    });
    const permClaim = await svc.claimJobForExecution(jPerm._id, "w1", "tok-p");
    const badReqErr = new Error("Invalid prompt variable");
    badReqErr.status = 400;
    const failedJob = await svc.failJob(permClaim.lease, badReqErr, { attempts: 1, maxAttempts: 3 });
    assert.strictEqual(failedJob.status, "failed");
    assert.strictEqual(failedJob.retryable, false);
    await assert.rejects(
      () => svc.resumeJob({ jobId: jPerm._id, actorUserId: USER_A, workerId: "w2" }),
      (err) => err instanceof JobRecoveryError && err.code === "JOB_NOT_RECOVERABLE"
    );

    // Retention cleanup: prunes expired terminal jobs, NEVER touches processing job
    const { job: jActive } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: "fp-active",
    });
    const activeClaim = await svc.claimJobForExecution(jActive._id, "w-act", "tok-act");
    await svc.saveStageCheckpoint(activeClaim.lease, {
      workflowType: "content_generation",
      stage: "outline",
      stages: { outline: SAMPLE_OUTLINE },
      meta: { requestId: "req-act", locale: "en" },
    });
    // Backdate expiresAt on both active and cancelled jobs
    model._docs.get(jActive._id).expiresAt = new Date(Date.now() - 1000);
    model._docs.get(jCancel._id).checkpoint = { dummy: true };
    model._docs.get(jCancel._id).expiresAt = new Date(Date.now() - 1000);

    const cleaned = await svc.cleanupExpiredCheckpoints(new Date());
    assert.strictEqual(cleaned.modifiedCount, 1);
    assert.strictEqual(model._docs.get(jCancel._id).checkpoint, null);
    assert.ok(model._docs.get(jActive._id).checkpoint !== null, "Active processing job checkpoint must NEVER be pruned");
  });

  // ── 5. Authorization, Safe Projection & Corrupted Checkpoint Handling ─────

  await test("5. Cross-user resume rejected (403); verified admin allowed; safe status view hides internal checkpoint & lockToken; corrupted checkpoint rejected", async () => {
    const model = createInMemoryAIJobModel();
    const svc = new WorkflowCheckpointService(model);

    const { job } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "topic_article",
      inputFingerprint: "fp-auth",
      articleId: POST_A,
    });
    const claim = await svc.claimJobForExecution(job._id, "w1", "secret-lock-token");
    await svc.saveStageCheckpoint(claim.lease, {
      workflowType: "content_generation",
      stage: "outline",
      stages: { outline: SAMPLE_OUTLINE },
      meta: { requestId: "req-auth", locale: "en", articleId: POST_A },
    });
    await svc.failJob(claim.lease, Object.assign(new Error("Temporary 503"), { status: 503 }), { attempts: 1, maxAttempts: 3 });

    // Safe status view never exposes internal checkpoint payload or lockToken
    const stored = await model.findById(job._id);
    const view = toSafeJobStatusView(stored);
    assert.strictEqual("checkpoint" in view, false);
    assert.strictEqual("lockToken" in view, false);
    assert.strictEqual(view.currentStage, "outline");
    assert.strictEqual(view.recoverable, true);
    assert.strictEqual(view.canResume, true);

    // Cross-user resume rejected with 403
    await assert.rejects(
      () => svc.resumeJob({ jobId: job._id, actorUserId: USER_B, isAdmin: false, workerId: "w2" }),
      (err) => err instanceof JobRecoveryError && err.status === 403
    );

    // Verified admin allowed
    const adminResumed = await svc.resumeJob({ jobId: job._id, actorUserId: ADMIN_ID, isAdmin: true, workerId: "w-admin" });
    assert.strictEqual(adminResumed.job.status, "processing");

    // Corrupted checkpoint version fails safely with CheckpointIntegrityError
    model._docs.get(job._id).checkpointVersion = 999;
    assert.throws(() => svc.restoreValidatedCheckpoint(model._docs.get(job._id)), CheckpointIntegrityError);
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 3 WP5.1D SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
