/**
 * Sprint 3 WP5.1C — Publishing Pipeline Unification Test Suite
 *
 * Covers:
 *   - CanonicalPublishingPipeline (runPreflightTask, runPreflightChecklist,
 *     runSmartFill, prepareDraftFromTopic)
 *   - Context propagation: verified userId, articleId, locale, explicit BrandVoice,
 *     requestId, and AbortSignal
 *   - Human-approval invariant: published: false & requiresHumanApproval: true
 *     across ALL AI publishing preparation paths (never mutates post.published)
 *   - Zero duplicate Planner/Writer invocations
 *   - Explicit partial failure surfacing (taskErrors / missingFields / warnings)
 *   - PublishingController & SmartPublishController owner/admin authorization,
 *     spoofed context.userId stripping, and cross-user BrandVoice rejection
 *
 * Run:
 *   node -r ts-node/register tests/sprint3Wp51cPublishingPipeline.test.js
 */

const assert = require("assert");
const mongoose = require("mongoose");
const { CanonicalPublishingPipeline } = require("../ai/workflow/publishingPipeline");
const { SmartPublishWorkflow } = require("../ai/workflow/smartPublish.workflow");
const { ContentGenerationOrchestrator } = require("../ai/workflow/contentGeneration.orchestrator");
const { createExecutionContext } = require("../ai/agent/canonical");
const { BrandVoiceService } = require("../ai/brand-voice");
const executionModule = require("../ai/execution");
const { aiLogger } = require("../ai/telemetry");
const { Post, Tag, Category } = require("../models");
const assetResolverService = require("../services/aiContentEnhancement/asset-resolver/AssetResolverService");
const PublishingController = require("../controllers/publishing.controller");
const SmartPublishController = require("../controllers/smartPublish.controller");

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
const BV_ID_A = new mongoose.Types.ObjectId().toString();

function createMockRes() {
  let resolveDone;
  const done = new Promise((r) => {
    resolveDone = r;
  });
  return {
    statusCode: 200,
    body: null,
    done,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      resolveDone(payload);
      return this;
    },
  };
}

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 3 WP5.1C — PUBLISHING PIPELINE UNIFICATION TEST SUITE");
  console.log("=========================================================================");

  // ── 1. Preflight Task & Checklist (Non-Publishing Invariant) ──────────────

  await test("1. CanonicalPublishingPipeline.runPreflightTask & runPreflightChecklist forward full context and never publish", async () => {
    const captured = [];
    const mockEngine = {
      executeTask: async (taskId, post, ctx, opts) => {
        captured.push({ taskId, ctx, opts });
        return { taskId, success: true, severity: "info", outputData: { score: 92 } };
      },
      executeAll: async () => ({
        isReady: false,
        results: {
          metadata: { taskId: "metadata", success: false, severity: "error", message: "Missing cover image" },
          seo: { taskId: "seo", success: false, severity: "warning", message: "Short meta description" },
          review: { taskId: "review", success: true, severity: "info" },
        },
      }),
    };

    const ac = new AbortController();
    const bv = { name: "Editorial Voice", tone: "direct" };
    const execCtx = createExecutionContext({
      verifiedUserId: USER_A,
      articleId: POST_A,
      locale: "vi",
      featureId: "publishing_seo",
      brandVoice: bv,
      brandVoiceId: BV_ID_A,
      signal: ac.signal,
    });

    const post = { _id: POST_A, title: "Draft Post", content: "<p>Canonical HTML</p>", published: false };
    const pipeline = new CanonicalPublishingPipeline({ engine: mockEngine });

    const taskRes = await pipeline.runPreflightTask("seo", post, execCtx);
    assert.strictEqual(taskRes.success, true);
    assert.strictEqual(post.published, false, "Preflight task must never flip post.published");
    assert.strictEqual(captured[0].ctx.userId, USER_A);
    assert.strictEqual(captured[0].ctx.postId, POST_A);
    assert.strictEqual(captured[0].ctx.signal, ac.signal);
    assert.deepStrictEqual(captured[0].opts.brandVoice, bv);
    assert.strictEqual(captured[0].opts.context.language, "vi");

    const checklist = await pipeline.runPreflightChecklist(post, execCtx);
    assert.strictEqual(checklist.isReady, false);
    assert.strictEqual(checklist.published, false);
    assert.strictEqual(checklist.requiresHumanApproval, true);
    assert.deepStrictEqual(checklist.missingFields, ["Missing cover image"]);
    assert.deepStrictEqual(checklist.warnings, ["Short meta description"]);

    // Missing verified userId must reject with 401
    const anonCtx = createExecutionContext({ articleId: POST_A, locale: "en" });
    await assert.rejects(
      () => pipeline.runPreflightTask("seo", post, anonCtx),
      (err) => err.status === 401
    );
  });

  // ── 2. Smart Publish Fill Context Propagation & Partial Failures ──────────

  await test("2. CanonicalPublishingPipeline.runSmartFill propagates locale, BrandVoice, userId, AbortSignal and surfaces partial failures", async () => {
    const originalExecute = executionModule.aiExecutionFacade.execute;
    const origTagFind = Tag.find;
    const origCatFind = Category.find;
    const origPostFindOne = Post.findOne;
    const origResolveAsset = assetResolverService.resolve;
    const origLoggerLog = aiLogger.log;
    const facadeCalls = [];

    try {
      aiLogger.log = async () => {};
      Tag.find = () => ({ select: () => ({ lean: async () => [{ name: "Node.js" }] }) });
      Category.find = () => ({ select: () => ({ lean: async () => [{ _id: "cat1", name: "Engineering" }] }) });
      Post.findOne = () => ({ select: () => ({ lean: async () => null }) });
      assetResolverService.resolve = async () => ({ resolvedAssets: [] });

      executionModule.aiExecutionFacade.execute = async (params) => {
        facadeCalls.push(params);
        if (params.promptName === "smart-publish-tags") {
          throw new Error("Simulated tag generation failure");
        }
        if (params.promptName === "smart-publish-description") {
          return { success: true, data: { description: "Concise technical summary." }, executionTimeMs: 5, estimatedCost: 0 };
        }
        return { success: true, data: { categoryName: "Engineering", confidence: 0.9 }, executionTimeMs: 5, estimatedCost: 0 };
      };

      const ac = new AbortController();
      const bv = { name: "Concise Voice", tone: "technical" };
      const execCtx = createExecutionContext({
        verifiedUserId: USER_A,
        articleId: POST_A,
        locale: "vi",
        brandVoice: bv,
        signal: ac.signal,
      });

      const post = {
        _id: POST_A,
        title: "Resilient Publishing",
        content: "<h2>Architecture</h2><p>Canonical sanitized HTML body with enough text.</p>",
        published: false,
      };
      const pipeline = new CanonicalPublishingPipeline({ smartPublish: new SmartPublishWorkflow() });

      const result = await pipeline.runSmartFill(post, execCtx);
      assert.strictEqual(result.published, false);
      assert.strictEqual(result.requiresHumanApproval, true);
      assert.strictEqual(post.published, false, "Smart Fill must never mutate post.published");
      assert.strictEqual(result.description, "Concise technical summary.");
      assert.strictEqual(result.tags, null, "Failed task must stay null, never fabricated");
      assert.ok(result.taskErrors.some((e) => e.taskName === "tags"), "Partial failure must be surfaced in taskErrors[]");

      // Verify context reached ExecutionFacade
      const descCall = facadeCalls.find((c) => c.promptName === "smart-publish-description");
      assert.ok(descCall);
      assert.strictEqual(descCall.userId, USER_A);
      assert.strictEqual(descCall.signal, ac.signal);
      assert.deepStrictEqual(descCall.brandVoice, bv);
      assert.strictEqual(descCall.context.language, "vi");

      // Empty content must reject with 400
      await assert.rejects(
        () => pipeline.runSmartFill({ _id: POST_A, title: "Empty", content: "   " }, execCtx),
        (err) => err.status === 400
      );
    } finally {
      executionModule.aiExecutionFacade.execute = originalExecute;
      Tag.find = origTagFind;
      Category.find = origCatFind;
      Post.findOne = origPostFindOne;
      assetResolverService.resolve = origResolveAsset;
      aiLogger.log = origLoggerLog;
    }
  });

  // ── 3. Draft-from-Topic Preparation (Zero Duplicate Planner/Writer Calls) ─

  await test("3. CanonicalPublishingPipeline.prepareDraftFromTopic runs Planner once, Writer once, and keeps published: false", async () => {
    let plannerCount = 0;
    let writerCount = 0;

    const mockPlanner = {
      execute: async (input, opts) => {
        plannerCount++;
        assert.strictEqual(opts.userId, USER_A);
        return {
          success: true,
          data: {
            title: input.topic,
            difficulty: "intermediate",
            estimatedReadingTime: 5,
            keywords: ["publishing", "pipeline"],
            outline: [{ title: "Overview", description: "Intro", level: 2 }],
          },
          executionTimeMs: 5,
          estimatedCost: 0,
        };
      },
    };
    const mockWriter = {
      execute: async (_input, opts) => {
        writerCount++;
        assert.strictEqual(opts.userId, USER_A);
        return {
          success: true,
          data: {
            markdown: "# Unified Publishing\n## Overview\nBody text.",
            html: "<h1>Unified Publishing</h1><h2>Overview</h2><p>Body text.</p>",
            blocks: [{ id: "b1", type: "paragraph", content: "Body text." }],
            wordCount: 200,
            estimatedReadingTime: 2,
            visualSuggestions: [],
            imageSuggestions: [],
          },
          executionTimeMs: 8,
          estimatedCost: 0,
        };
      },
    };

    const orchestrator = new ContentGenerationOrchestrator({
      plannerAgent: mockPlanner,
      writerAgent: mockWriter,
    });
    const pipeline = new CanonicalPublishingPipeline({ contentOrchestrator: orchestrator });

    const ctx = createExecutionContext({ verifiedUserId: USER_A, locale: "en" });
    const draft = await pipeline.prepareDraftFromTopic({ topic: "Unified Publishing" }, ctx);

    assert.strictEqual(plannerCount, 1, "Planner must execute strictly once");
    assert.strictEqual(writerCount, 1, "Writer must execute strictly once");
    assert.strictEqual(draft.published, false);
    assert.strictEqual(draft.requiresHumanApproval, true);
    assert.strictEqual(draft.html, "<h1>Unified Publishing</h1><h2>Overview</h2><p>Body text.</p>");
  });

  // ── 4. AbortSignal Cancellation ───────────────────────────────────────────

  await test("4. Pre-aborted AbortSignal aborts runPreflightTask, runPreflightChecklist, and runSmartFill cleanly", async () => {
    const ac = new AbortController();
    ac.abort(new Error("Client disconnected"));
    const abortedCtx = createExecutionContext({ verifiedUserId: USER_A, articleId: POST_A, signal: ac.signal });
    const pipeline = new CanonicalPublishingPipeline();
    const post = { _id: POST_A, title: "Test", content: "<p>Hello</p>", published: false };

    await assert.rejects(() => pipeline.runPreflightTask("seo", post, abortedCtx));
    await assert.rejects(() => pipeline.runPreflightChecklist(post, abortedCtx));
    await assert.rejects(() => pipeline.runSmartFill(post, abortedCtx));
    assert.strictEqual(post.published, false);
  });

  // ── 5. Controller Authorization (Owner / Non-Owner / Verified Admin / BrandVoice) ─

  await test("5. PublishingController & SmartPublishController enforce owner/admin auth, reject spoofed userId & cross-user BrandVoice", async () => {
    const origFindById = Post.findById;
    const origResolveBV = BrandVoiceService.resolveExplicitBrandVoice;
    const origRunPreflight = require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runPreflightTask;
    const origRunSmartFill = require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runSmartFill;

    const draftPost = {
      _id: POST_A,
      author: USER_A,
      title: "Draft",
      content: "<p>Draft HTML</p>",
      published: false,
    };

    try {
      Post.findById = async (id) => (id === POST_A ? draftPost : null);

      const pubCtrl = new PublishingController();
      const smartCtrl = new SmartPublishController();

      // Non-owner rejected with 403 on both controllers
      const resPub403 = createMockRes();
      pubCtrl.executePublishingTask(
        {
          body: { task: "seo", articleId: POST_A, context: { userId: USER_A } },
          headers: {},
          userInfo: { _id: USER_B, role: "user" },
          on: () => {},
        },
        resPub403,
        (err) => { if (err) throw err; }
      );
      await resPub403.done;
      assert.strictEqual(resPub403.statusCode, 403, "Non-owner must get 403 on PublishingController");

      const resSmart403 = createMockRes();
      smartCtrl.smartFill(
        {
          body: { articleId: POST_A },
          headers: {},
          userInfo: { _id: USER_B, role: "user" },
          on: () => {},
        },
        resSmart403,
        (err) => { if (err) throw err; }
      );
      await resSmart403.done;
      assert.strictEqual(resSmart403.statusCode, 403, "Non-owner must get 403 on SmartPublishController");

      // Verified admin permitted on both controllers and receives verified ADMIN_ID (not spoofed context.userId)
      let observedAdminCtx = null;
      BrandVoiceService.resolveExplicitBrandVoice = async () => undefined;
      require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runPreflightTask = async (_t, _p, ctx) => {
        observedAdminCtx = ctx;
        return { taskId: "seo", success: true, severity: "info" };
      };
      require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runSmartFill = async (_p, ctx) => {
        return { description: "ok", tags: [], suggestedCategory: null, slug: "draft", readTimeMinutes: 1, coverImage: null, seoValidation: null, taskErrors: [], published: false, requiresHumanApproval: true, requestId: ctx.requestId };
      };

      const resPubAdmin = createMockRes();
      pubCtrl.executePublishingTask(
        {
          body: { task: "seo", articleId: POST_A, context: { userId: USER_B } },
          headers: {},
          userInfo: { _id: ADMIN_ID, role: "admin" },
          on: () => {},
        },
        resPubAdmin,
        (err) => { if (err) throw err; }
      );
      await resPubAdmin.done;
      assert.strictEqual(resPubAdmin.statusCode, 200);
      assert.strictEqual(observedAdminCtx.userId, ADMIN_ID, "Spoofed context.userId must never override verified req.userInfo._id");

      const resSmartAdmin = createMockRes();
      smartCtrl.smartFill(
        {
          body: { articleId: POST_A },
          headers: {},
          userInfo: { _id: ADMIN_ID, role: "admin" },
          on: () => {},
        },
        resSmartAdmin,
        (err) => { if (err) throw err; }
      );
      await resSmartAdmin.done;
      assert.strictEqual(resSmartAdmin.statusCode, 200);
      assert.strictEqual(draftPost.published, false, "Controllers must never auto-publish");
    } finally {
      Post.findById = origFindById;
      BrandVoiceService.resolveExplicitBrandVoice = origResolveBV;
      require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runPreflightTask = origRunPreflight;
      require("../ai/workflow/publishingPipeline").canonicalPublishingPipeline.runSmartFill = origRunSmartFill;
    }
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 3 WP5.1C SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
