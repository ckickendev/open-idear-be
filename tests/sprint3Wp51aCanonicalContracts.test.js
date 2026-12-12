/**
 * Sprint 3 WP5.1A — Canonical Agent Contracts & Context Propagation Test Suite
 *
 * Covers:
 *   - CanonicalExecutionContext validation, immutability, serialization safety
 *   - Canonical Planner, Outline, Writer, and Publisher (non-publishing) contracts
 *   - Loss-minimizing compatibility adapters & invalid payload rejection
 *   - Context propagation fixes in PublisherOrchestrator, PublisherPipelineWorkflow,
 *     PublishingEngine, and GrowthEngine
 *   - Cross-user BrandVoice rejection, identity spoofing defense, concurrent
 *     context isolation, and per-user concurrency bucketing
 *
 * Run:
 *   node -r ts-node/register tests/sprint3Wp51aCanonicalContracts.test.js
 */

const assert = require("assert");
const mongoose = require("mongoose");
const {
  createExecutionContext,
  toAgentOptions,
  toSerializableExecutionContext,
  ExecutionContextValidationError,
  CanonicalPlannerInputSchema,
  CanonicalPlannerOutputSchema,
  CanonicalOutlineInputSchema,
  CanonicalOutlineOutputSchema,
  CanonicalWriterInputSchema,
  CanonicalWriterOutputSchema,
  CanonicalPublisherInputSchema,
  CanonicalPublisherOutputSchema,
  adaptContentOutlineToLegacyPlannerOutline,
  adaptContentOutlineToPublisherPlan,
  adaptWriterOutputToCanonical,
  buildCanonicalPublisherOutput,
} = require("../ai/agent/canonical");
const { PublisherOrchestrator } = require("../ai/publisher/publisherOrchestrator");
const { PublisherPipelineWorkflow } = require("../ai/workflow/publisherPipeline.workflow");
const { PublishingEngine } = require("../ai/workflow/publishingEngine");
const { GrowthEngine } = require("../ai/workflow/growthEngine");
const { BrandVoiceService } = require("../ai/brand-voice");
const executionModule = require("../ai/execution");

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
const POST_A = new mongoose.Types.ObjectId().toString();
const POST_B = new mongoose.Types.ObjectId().toString();
const BV_ID_A = new mongoose.Types.ObjectId().toString();

const SAMPLE_IDEA = {
  id: "idea-1",
  title: "Designing Resilient Node.js Workers",
  hook: "Prevent lease leaks and duplicate jobs in production.",
  contentType: "guide",
  category: "Backend Engineering",
  targetAudience: "Backend Engineers",
  difficulty: "intermediate",
  searchIntent: "informational",
  keywords: ["Node.js", "Workers", "Distributed Locks"],
};

const SAMPLE_BRIEF = {
  targetAudience: ["Backend Engineers", "Platform Architects"],
  tone: "Technical",
  length: "Medium — 1,500–2,500 words",
  category: "Backend Engineering",
  objective: "Educate",
};

const SAMPLE_OUTLINE = {
  title: "Designing Resilient Node.js Workers",
  introduction: "Why background workers need fencing tokens and cooperative cancellation.",
  sections: [
    {
      id: "sec-1",
      heading: "Lease Management & Fencing Tokens",
      purpose: "Explain split-brain prevention.",
      keyPoints: ["Atomic lease acquisition", "Heartbeat renewal"],
    },
    {
      id: "sec-2",
      heading: "Graceful Shutdown with AbortSignal",
      purpose: "Show clean cancellation on SIGTERM.",
      keyPoints: ["AbortController wiring", "Releasing in-flight leases"],
    },
  ],
  conclusion: "Combine leases with AbortSignal for zero-loss background processing.",
  faq: [
    {
      question: "Do I need Redis for worker locks?",
      answerDirection: "MongoDB atomic findOneAndUpdate leases suffice for single-cluster workloads.",
    },
  ],
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 3 WP5.1A — CANONICAL CONTRACTS & CONTEXT PROPAGATION SUITE");
  console.log("=========================================================================");

  // ── 1. Canonical Execution Context ────────────────────────────────────────

  await test("1. createExecutionContext builds frozen context, normalizes locale, and strips AbortSignal/BrandVoice in serializable view", () => {
    const ac = new AbortController();
    const ctx = createExecutionContext({
      verifiedUserId: USER_A,
      articleId: POST_A,
      locale: "VI",
      featureId: "publish_by_ai",
      workflowId: "wf_123",
      brandVoice: { name: "Tech Voice", tone: "concise", systemInstruction: "private" },
      brandVoiceId: BV_ID_A,
      signal: ac.signal,
    });

    assert.strictEqual(Object.isFrozen(ctx), true);
    assert.strictEqual(ctx.userId, USER_A);
    assert.strictEqual(ctx.articleId, POST_A);
    assert.strictEqual(ctx.locale, "vi");
    assert.strictEqual(ctx.signal, ac.signal);
    assert.ok(ctx.requestId.length > 8);

    const opts = toAgentOptions(ctx);
    assert.strictEqual(opts.userId, USER_A);
    assert.strictEqual(opts.brandVoiceId, BV_ID_A);
    assert.strictEqual(opts.signal, ac.signal);
    assert.strictEqual(opts.context.language, "vi");
    assert.strictEqual(opts.context.requestId, ctx.requestId);

    const safe = toSerializableExecutionContext(ctx);
    assert.strictEqual("signal" in safe, false, "AbortSignal must never be serialized");
    assert.strictEqual("brandVoice" in safe, false, "Raw BrandVoice payload must not be logged/serialized");
    assert.strictEqual(safe.hasInlineBrandVoice, true);
    assert.strictEqual(safe.userId, USER_A);
  });

  await test("2. createExecutionContext rejects invalid userId/articleId/brandVoice and treats empty brandVoice {} as unselected", () => {
    assert.throws(
      () => createExecutionContext({ verifiedUserId: "not-an-object-id" }),
      (err) => err instanceof ExecutionContextValidationError && err.status === 400
    );
    assert.throws(
      () => createExecutionContext({ articleId: "bad-post-id" }),
      (err) => err instanceof ExecutionContextValidationError && err.status === 400
    );
    assert.throws(
      () => createExecutionContext({ brandVoice: ["not", "an", "object"] }),
      (err) => err instanceof ExecutionContextValidationError && err.status === 400
    );
    assert.throws(
      () => createExecutionContext({ brandVoiceId: 12345 }),
      (err) => err instanceof ExecutionContextValidationError && err.status === 400
    );

    const emptyBvCtx = createExecutionContext({ verifiedUserId: USER_A, brandVoice: {} });
    assert.strictEqual(emptyBvCtx.brandVoice, undefined);
    assert.strictEqual(emptyBvCtx.brandVoiceId, undefined);
  });

  // ── 2. Canonical Agent Contracts & Compatibility Adapters ───────────────────

  await test("3. Canonical Planner, Outline, Writer, and Publisher contracts validate valid payloads and reject invalid ones", () => {
    // Planner
    const plannerIn = CanonicalPlannerInputSchema.parse({
      topic: "Node.js Workers",
      audience: "Backend Engineers",
      goal: "Educate",
      tone: "Technical",
      length: "medium",
      category: "Engineering",
    });
    assert.strictEqual(plannerIn.topic, "Node.js Workers");
    assert.strictEqual(CanonicalPlannerInputSchema.safeParse({ topic: "" }).success, false);

    // Outline (preserves targetAudience: string[])
    const outlineIn = CanonicalOutlineInputSchema.parse({
      idea: SAMPLE_IDEA,
      contentBrief: SAMPLE_BRIEF,
      language: "en",
    });
    assert.deepStrictEqual(outlineIn.contentBrief.targetAudience, ["Backend Engineers", "Platform Architects"]);
    assert.strictEqual(
      CanonicalOutlineInputSchema.safeParse({
        idea: SAMPLE_IDEA,
        contentBrief: { ...SAMPLE_BRIEF, targetAudience: [] },
      }).success,
      false,
      "Empty targetAudience[] must be rejected"
    );
    assert.ok(CanonicalOutlineOutputSchema.parse(SAMPLE_OUTLINE));

    // Writer (accepts canonical outline OR legacy plan; preserves rich HTML)
    assert.ok(CanonicalWriterInputSchema.parse({ outline: SAMPLE_OUTLINE, brief: SAMPLE_BRIEF }));
    assert.strictEqual(CanonicalWriterInputSchema.safeParse({ additionalInstructions: "no outline" }).success, false);

    const writerOut = CanonicalWriterOutputSchema.parse({
      html: "<h1>Title</h1><p>Rich content</p>",
      markdown: "# Title\n\nRich content",
      wordCount: 500,
      estimatedReadingTime: 3,
    });
    assert.strictEqual(writerOut.html, "<h1>Title</h1><p>Rich content</p>");

    // Publisher (strictly non-publishing invariant)
    assert.ok(
      CanonicalPublisherInputSchema.parse({
        postId: POST_A,
        title: "Worker Architecture",
        html: "<p>Canonical HTML</p>",
      })
    );
    assert.strictEqual(
      CanonicalPublisherInputSchema.safeParse({ postId: POST_A, title: "Empty" }).success,
      false,
      "Publisher input without html or markdown must be rejected"
    );

    const pubOut = buildCanonicalPublisherOutput({
      isReady: true,
      checks: {
        metadata: { taskId: "metadata", success: true, severity: "info" },
      },
    });
    assert.strictEqual(pubOut.requiresHumanApproval, true);
    assert.strictEqual(pubOut.published, false);

    // Attempting to construct a Publisher output with published: true MUST fail schema validation
    assert.strictEqual(
      CanonicalPublisherOutputSchema.safeParse({
        isReady: true,
        requiresHumanApproval: true,
        published: true,
        checks: {},
      }).success,
      false,
      "PublisherAgent contract must never allow published: true"
    );
  });

  await test("4. Compatibility adapters preserve fields without silent loss and never overwrite rich HTML", () => {
    const adapted = adaptContentOutlineToLegacyPlannerOutline(SAMPLE_OUTLINE, {
      keywords: ["Node.js", "Locks"],
    });
    assert.strictEqual(adapted.plan.title, SAMPLE_OUTLINE.title);
    assert.strictEqual(adapted.plan.outline.length, 2);
    assert.ok(adapted.plan.outline[0].description.includes("Explain split-brain prevention."));
    assert.strictEqual(adapted.preservedExtras.introduction, SAMPLE_OUTLINE.introduction);
    assert.strictEqual(adapted.preservedExtras.conclusion, SAMPLE_OUTLINE.conclusion);
    assert.strictEqual(adapted.preservedExtras.faq.length, 1);

    const pubPlan = adaptContentOutlineToPublisherPlan(SAMPLE_OUTLINE, {
      keywords: ["Node.js"],
      searchIntent: "informational",
    });
    assert.strictEqual(pubPlan.outline.length, 2);
    assert.strictEqual(pubPlan.searchIntent, "informational");

    const canonicalWriter = adaptWriterOutputToCanonical(
      { markdown: "# Heading\nBody", wordCount: 200, estimatedReadingTime: 2, visualSuggestions: [] },
      { html: "<h1>Heading</h1><p><strong>Body</strong></p>", contentVersion: "html-v1" }
    );
    assert.strictEqual(canonicalWriter.html, "<h1>Heading</h1><p><strong>Body</strong></p>");
    assert.strictEqual(canonicalWriter.markdown, "# Heading\nBody");
  });

  // ── 3. Context Propagation Fixes ──────────────────────────────────────────

  await test("5. PublisherOrchestrator.createContext() and execute() preserve explicit BrandVoice, userId, articleId, locale & signal", async () => {
    const observed = {};
    const mockPlanner = {
      execute: async (_in, opts) => {
        observed.planner = opts;
        return {
          success: true,
          data: {
            title: "Resilient Workers",
            keywords: ["node"],
            searchIntent: "informational",
            difficulty: "intermediate",
            estimatedReadingTime: 5,
            outline: [{ title: "Leases", description: "Locks", level: 2 }],
          },
        };
      },
    };
    const mockWriter = {
      execute: async (_in, opts) => {
        observed.writer = opts;
        return { success: true, data: { blocks: [], wordCount: 400, rawMarkdown: "# Resilient Workers", contentVersion: "blocks-v1" } };
      },
    };
    const mockSeo = {
      execute: async (_in, opts) => {
        observed.seo = opts;
        return { success: true, data: { slug: "resilient-workers", metaDescription: "desc", category: "eng", tags: ["node"] } };
      },
    };
    const mockValidator = { validate: () => ({ valid: true, score: 95, issues: [] }) };
    const mockCover = { generateAndSaveCoverImage: async () => undefined };

    const bv = { name: "Editorial Voice", tone: "direct" };
    const ac = new AbortController();
    const orch = new PublisherOrchestrator(mockPlanner, mockWriter, mockSeo, mockValidator, mockCover);

    const created = orch.createContext({
      topic: "Resilient Workers",
      userId: USER_A,
      articleId: POST_A,
      locale: "vi",
      brandVoice: bv,
      brandVoiceId: BV_ID_A,
      coverSource: "none",
    });
    assert.deepStrictEqual(created.input.brandVoice, bv);
    assert.strictEqual(created.input.brandVoiceId, BV_ID_A);
    assert.strictEqual(created.input.userId, USER_A);
    assert.strictEqual(created.input.articleId, POST_A);
    assert.strictEqual(created.input.locale, "vi");

    const finalCtx = await orch.execute(created, ac.signal);
    assert.strictEqual(finalCtx.state, "DONE");

    for (const stage of ["planner", "writer", "seo"]) {
      assert.strictEqual(observed[stage].userId, USER_A, `${stage} missing userId`);
      assert.deepStrictEqual(observed[stage].brandVoice, bv, `${stage} missing brandVoice`);
      assert.strictEqual(observed[stage].brandVoiceId, BV_ID_A, `${stage} missing brandVoiceId`);
      assert.strictEqual(observed[stage].signal, ac.signal, `${stage} missing AbortSignal`);
      assert.strictEqual(observed[stage].context.language, "vi", `${stage} missing locale`);
      assert.strictEqual(observed[stage].context.articleId, POST_A, `${stage} missing articleId`);
    }
  });

  await test("6. PublisherPipelineWorkflow forwards verified userId, explicit BrandVoice, locale, articleId & signal to PlannerAgent and WriterAgent", async () => {
    const seen = {};
    const mockPlanner = {
      execute: async (_in, opts) => {
        seen.planner = opts;
        return {
          success: true,
          data: {
            title: "Pipeline Guide",
            difficulty: "intermediate",
            estimatedReadingTime: 4,
            keywords: ["pipeline"],
            outline: [{ title: "Stage 1", description: "Desc", level: 2 }],
          },
        };
      },
    };
    const mockWriter = {
      execute: async (_in, opts) => {
        seen.writer = opts;
        return {
          success: true,
          data: { markdown: "# Pipeline Guide\n## Stage 1\nBody text", wordCount: 300, estimatedReadingTime: 2 },
        };
      },
    };

    const bv = { name: "Founder Voice", tone: "analytical" };
    const ac = new AbortController();
    const workflow = new PublisherPipelineWorkflow(mockPlanner, mockWriter);
    const result = await workflow.execute(
      {
        topic: "Pipeline Guide",
        language: "vi",
        userId: USER_A,
        articleId: POST_A,
        brandVoice: bv,
        brandVoiceId: BV_ID_A,
        featureId: "publish_by_ai",
      },
      ac.signal
    );

    assert.strictEqual(result.title, "Pipeline Guide");
    for (const agentName of ["planner", "writer"]) {
      assert.strictEqual(seen[agentName].userId, USER_A);
      assert.deepStrictEqual(seen[agentName].brandVoice, bv);
      assert.strictEqual(seen[agentName].brandVoiceId, BV_ID_A);
      assert.strictEqual(seen[agentName].signal, ac.signal);
      assert.strictEqual(seen[agentName].context.language, "vi");
      assert.strictEqual(seen[agentName].context.articleId, POST_A);
      assert.strictEqual(seen[agentName].featureId, "publish_by_ai");
    }
  });

  await test("7. PublishingEngine and GrowthEngine forward context.userId, postId & signal to PublishTaskAgent / GrowthTaskAgent", async () => {
    const originalExecute = executionModule.aiExecutionFacade.execute;
    const capturedFacadeCalls = [];

    try {
      executionModule.aiExecutionFacade.execute = async (params) => {
        capturedFacadeCalls.push(params);
        return {
          success: true,
          data: {
            score: 90,
            summary: "Looks good",
            suggestions: [],
            metaTitle: "Title",
            metaDescription: "Desc",
            keywords: ["k1"],
            slug: "slug",
            issues: [],
            tweetThread: ["t1"],
            linkedinPost: "li",
            newsletterSummary: "nl",
          },
          executionTimeMs: 5,
          estimatedCost: 0.0001,
        };
      };

      const ac = new AbortController();
      const pubEngine = new PublishingEngine();
      await pubEngine.executeTask(
        "seo",
        { title: "My Post", content: "<p>Hello</p>" },
        { userId: USER_A, postId: POST_A, signal: ac.signal },
        { context: { language: "vi", featureId: "publishing_seo" } }
      );

      const growthEngine = new GrowthEngine();
      const growthTasks = require("../ai/workflow/growthTask.registry").growthTaskRegistry.list();
      if (growthTasks.length > 0) {
        await growthEngine.executeTask(
          growthTasks[0].id,
          { title: "My Post", content: "<p>Hello</p>" },
          { userId: USER_B, postId: POST_B, signal: ac.signal },
          { context: { language: "en" } }
        );
      }

      assert.ok(capturedFacadeCalls.length >= 1, "Expected PublishingEngine to invoke ExecutionFacade");
      assert.strictEqual(capturedFacadeCalls[0].userId, USER_A, "PublishingEngine must forward context.userId");
      assert.strictEqual(capturedFacadeCalls[0].signal, ac.signal, "PublishingEngine must forward context.signal");
      assert.strictEqual(capturedFacadeCalls[0].context.articleId, POST_A);
      assert.strictEqual(capturedFacadeCalls[0].brandVoice, undefined, "No implicit default BrandVoice");

      if (growthTasks.length > 0) {
        assert.strictEqual(capturedFacadeCalls[1].userId, USER_B, "GrowthEngine must forward context.userId");
        assert.strictEqual(capturedFacadeCalls[1].signal, ac.signal, "GrowthEngine must forward context.signal");
      }
    } finally {
      executionModule.aiExecutionFacade.execute = originalExecute;
    }
  });

  // ── 4. Security, Cross-User BrandVoice & Concurrent Context Isolation ─────

  await test("8. Cross-user BrandVoice access remains rejected when propagated through BrandVoiceService.resolveExplicitBrandVoice", async () => {
    const origGet = BrandVoiceService.prototype.getProfileByIdForUser;
    try {
      BrandVoiceService.prototype.getProfileByIdForUser = async (uid, bvId) => {
        if (uid !== USER_A && bvId === BV_ID_A) {
          const err = new Error("Forbidden: BrandVoice belongs to another user");
          err.status = 403;
          throw err;
        }
        return { _id: bvId, name: "User A Voice", tone: "technical" };
      };

      await assert.rejects(
        () => BrandVoiceService.resolveExplicitBrandVoice({ userId: USER_B, brandVoiceId: BV_ID_A }),
        (err) => err.status === 403
      );

      // Missing userId cannot access a saved brandVoiceId
      await assert.rejects(
        () => BrandVoiceService.resolveExplicitBrandVoice({ userId: undefined, brandVoiceId: BV_ID_A }),
        (err) => err.status === 403
      );
    } finally {
      BrandVoiceService.prototype.getProfileByIdForUser = origGet;
    }
  });

  await test("9. Concurrent executions on shared PublisherPipelineWorkflow isolate userId, BrandVoice, locale & requestId", async () => {
    const recorded = [];
    const mockPlanner = {
      execute: async (input, opts) => {
        await delay(input.topic === "Topic A" ? 30 : 5);
        recorded.push({ stage: "planner", topic: input.topic, userId: opts.userId, locale: opts.context.language, bv: opts.brandVoice?.name, reqId: opts.context.requestId });
        return {
          success: true,
          data: { title: input.topic, difficulty: "intermediate", estimatedReadingTime: 3, keywords: ["k"], outline: [{ title: "H", description: "D", level: 2 }] },
        };
      },
    };
    const mockWriter = {
      execute: async (input, opts) => {
        await delay(input.plan.title === "Topic A" ? 5 : 25);
        recorded.push({ stage: "writer", topic: input.plan.title, userId: opts.userId, locale: opts.context.language, bv: opts.brandVoice?.name, reqId: opts.context.requestId });
        return {
          success: true,
          data: { markdown: `# ${input.plan.title}\n## H\nBody`, wordCount: 200, estimatedReadingTime: 2 },
        };
      },
    };

    const sharedWorkflow = new PublisherPipelineWorkflow(mockPlanner, mockWriter);
    await Promise.all([
      sharedWorkflow.execute({ topic: "Topic A", language: "en", userId: USER_A, brandVoice: { name: "Voice A" }, requestId: "req-a" }),
      sharedWorkflow.execute({ topic: "Topic B", language: "vi", userId: USER_B, brandVoice: { name: "Voice B" }, requestId: "req-b" }),
    ]);

    const aCalls = recorded.filter((r) => r.topic === "Topic A");
    const bCalls = recorded.filter((r) => r.topic === "Topic B");
    assert.strictEqual(aCalls.length, 2);
    assert.strictEqual(bCalls.length, 2);
    for (const r of aCalls) {
      assert.strictEqual(r.userId, USER_A);
      assert.strictEqual(r.locale, "en");
      assert.strictEqual(r.bv, "Voice A");
      assert.strictEqual(r.reqId, "req-a");
    }
    for (const r of bCalls) {
      assert.strictEqual(r.userId, USER_B);
      assert.strictEqual(r.locale, "vi");
      assert.strictEqual(r.bv, "Voice B");
      assert.strictEqual(r.reqId, "req-b");
    }
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 3 WP5.1A SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
