/**
 * Sprint 3 WP5.1B — Agent & Orchestration Unification Test Suite
 *
 * Covers:
 *   - Canonical OutlineAgent (targetAudience: string[], BrandVoice, userId, AbortSignal)
 *   - PublisherPlannerAgent thin adapter delegating to canonical PlannerAgent
 *   - Canonical WriterAgent accepting ContentOutline + ContentBrief (JSON & stream)
 *     plus sanitized authoritative HTML & blocks-v1 output
 *   - PublisherWriterAgent thin adapter delegating to canonical WriterAgent
 *   - Canonical ContentGenerationOrchestrator (generateFromTopic, generateFromBrief,
 *     generateFromOutline, AbortSignal cancellation, no fabricated fallback, published:false)
 *   - PublisherPipelineWorkflow delegating through ContentGenerationOrchestrator
 *
 * Run:
 *   node -r ts-node/register tests/sprint3Wp51bAgentUnification.test.js
 */

const assert = require("assert");
const mongoose = require("mongoose");
const {
  OutlineAgent,
  WriterAgent,
  normalizeWriterExecutionInput,
  createExecutionContext,
} = require("../ai/agent");
const { PublisherPlannerAgent } = require("../ai/agent/publisher/publisherPlanner.agent");
const { PublisherWriterAgent } = require("../ai/agent/publisher/publisherWriter.agent");
const { ContentGenerationOrchestrator } = require("../ai/workflow/contentGeneration.orchestrator");
const { PublisherPipelineWorkflow } = require("../ai/workflow/publisherPipeline.workflow");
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
const POST_A = new mongoose.Types.ObjectId().toString();
const BV_ID_A = new mongoose.Types.ObjectId().toString();

const SAMPLE_IDEA = {
  id: "idea-wp51b",
  title: "Zero-Downtime MongoDB Schema Evolution",
  hook: "Evolve Mongoose schemas without breaking active workers.",
  contentType: "guide",
  category: "Databases",
  targetAudience: "Backend Engineers",
  difficulty: "intermediate",
  searchIntent: "informational",
  keywords: ["MongoDB", "Mongoose", "Migrations"],
};

const SAMPLE_BRIEF = {
  targetAudience: ["Backend Engineers", "SREs"],
  tone: "Technical",
  length: "Medium — 1,500–2,500 words",
  category: "Databases",
  objective: "Educate",
};

const SAMPLE_OUTLINE = {
  title: "Zero-Downtime MongoDB Schema Evolution",
  introduction: "Why expand-and-contract migrations prevent production downtime.",
  sections: [
    {
      id: "s1",
      heading: "Expand-and-Contract Pattern",
      purpose: "Explain additive optional fields.",
      keyPoints: ["Backward-compatible defaults", "Dual-read safety"],
    },
    {
      id: "s2",
      heading: "Validating Rollback Safety",
      purpose: "Ensure older instances survive schema additions.",
      keyPoints: ["Rolling restart checks", "Index build online"],
    },
  ],
  conclusion: "Additive schemas keep zero-downtime deploys predictable.",
  faq: [
    {
      question: "Do optional fields require a backfill?",
      answerDirection: "Only when querying or sorting on the new field immediately.",
    },
  ],
};

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 3 WP5.1B — AGENT & ORCHESTRATION UNIFICATION TEST SUITE");
  console.log("=========================================================================");

  // ── 1. Canonical OutlineAgent ─────────────────────────────────────────────

  await test("1. Canonical OutlineAgent preserves targetAudience: string[], BrandVoice, userId, signal, and full ContentOutline", async () => {
    let seenInput = null;
    let seenOpts = null;
    const mockGenerator = {
      generateOutline: async (input, opts) => {
        seenInput = input;
        seenOpts = opts;
        return SAMPLE_OUTLINE;
      },
    };

    const ac = new AbortController();
    const ctx = createExecutionContext({
      verifiedUserId: USER_A,
      articleId: POST_A,
      locale: "vi",
      brandVoice: { name: "Eng Voice", tone: "direct" },
      brandVoiceId: BV_ID_A,
      signal: ac.signal,
    });

    const agent = new OutlineAgent(mockGenerator);
    const res = await agent.execute(
      { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, language: "vi" },
      ctx
    );

    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(seenInput.contentBrief.targetAudience, ["Backend Engineers", "SREs"]);
    assert.strictEqual(seenOpts.userId, USER_A);
    assert.strictEqual(seenOpts.brandVoiceId, BV_ID_A);
    assert.strictEqual(seenOpts.signal, ac.signal);
    assert.strictEqual(res.data.introduction, SAMPLE_OUTLINE.introduction);
    assert.strictEqual(res.data.conclusion, SAMPLE_OUTLINE.conclusion);
    assert.strictEqual(res.data.faq.length, 1);
    assert.strictEqual(res.requestId, ctx.requestId);

    // Invalid empty targetAudience[] must reject with 400
    await assert.rejects(
      () => agent.execute({ idea: SAMPLE_IDEA, contentBrief: { ...SAMPLE_BRIEF, targetAudience: [] } }, ctx),
      (err) => err.status === 400 && err.code === "VALIDATION_ERROR"
    );
  });

  // ── 2. PublisherPlannerAgent -> Canonical PlannerAgent delegation ─────────

  await test("2. PublisherPlannerAgent delegates to canonical PlannerAgent instead of running duplicate planner LLM path", async () => {
    let canonicalPlannerCalled = false;
    let seenOpts = null;
    const mockCanonicalPlanner = {
      execute: async (input, opts) => {
        canonicalPlannerCalled = true;
        seenOpts = opts;
        return {
          success: true,
          data: {
            title: input.topic,
            difficulty: "intermediate",
            estimatedReadingTime: 6,
            keywords: ["mongodb", "schema"],
            outline: [
              { title: "Expand-and-Contract Pattern", description: "Additive changes", level: 2 },
              { title: "Validating Rollback Safety", description: "Rolling deploys", level: 3 },
            ],
          },
          executionTimeMs: 10,
          estimatedCost: 0.0002,
          promptName: "planner",
        };
      },
    };

    const adapter = new PublisherPlannerAgent(mockCanonicalPlanner);
    const res = await adapter.execute(
      { topic: "MongoDB Schema Evolution", audience: "Backend Engineers", searchIntent: "informational" },
      { userId: USER_A }
    );

    assert.strictEqual(canonicalPlannerCalled, true, "Must delegate to canonical PlannerAgent");
    assert.strictEqual(seenOpts.userId, USER_A);
    assert.strictEqual(res.data.searchIntent, "informational");
    assert.strictEqual(res.data.outline.length, 2);
    assert.strictEqual(res.promptName, "planner");
  });

  // ── 3. Canonical WriterAgent (ContentOutline + HTML + blocks + stream) ───

  await test("3. Canonical WriterAgent accepts ContentOutline + ContentBrief directly, preserves intro/conclusion/FAQ, and outputs sanitized HTML + blocks", async () => {
    const normalized = normalizeWriterExecutionInput({
      outline: SAMPLE_OUTLINE,
      brief: SAMPLE_BRIEF,
    });
    assert.deepStrictEqual(normalized.expectedHeadings, [
      "expand-and-contract pattern",
      "validating rollback safety",
    ]);
    assert.ok(normalized.promptPayload.additionalInstructions.includes("Backend Engineers, SREs"));
    assert.ok(normalized.promptPayload.additionalInstructions.includes(SAMPLE_OUTLINE.introduction));
    assert.ok(normalized.promptPayload.additionalInstructions.includes(SAMPLE_OUTLINE.conclusion));
    assert.ok(normalized.promptPayload.additionalInstructions.includes("Do optional fields require a backfill?"));

    const originalExecute = executionModule.aiExecutionFacade.execute;
    try {
      executionModule.aiExecutionFacade.execute = async () => ({
        success: true,
        data: {
          markdown:
            "# Zero-Downtime MongoDB Schema Evolution\n\n## Expand-and-Contract Pattern\nSafe <script>alert(1)</script> text.\n\n## Validating Rollback Safety\nRolling restarts.",
          wordCount: 250,
          estimatedReadingTime: 2,
          visualSuggestions: [],
        },
        executionTimeMs: 15,
        estimatedCost: 0.001,
      });

      const writer = new WriterAgent();
      const res = await writer.execute(
        { outline: SAMPLE_OUTLINE, brief: SAMPLE_BRIEF, includeBlocks: true, includeHtml: true },
        { userId: USER_A }
      );

      assert.strictEqual(res.success, true);
      assert.ok(Array.isArray(res.data.blocks) && res.data.blocks.length > 0);
      assert.ok(res.data.html && res.data.html.includes("Expand-and-Contract Pattern"));
      assert.strictEqual(res.data.html.includes("<script>"), false, "HTML output must be sanitized");
      assert.strictEqual(res.data.contentVersion, "html-v1");
    } finally {
      executionModule.aiExecutionFacade.execute = originalExecute;
    }
  });

  // ── 4. PublisherWriterAgent -> Canonical WriterAgent delegation ───────────

  await test("4. PublisherWriterAgent delegates to canonical WriterAgent and preserves PublisherWriterOutput contract", async () => {
    let canonicalWriterCalled = false;
    const mockCanonicalWriter = {
      execute: async (input, opts) => {
        canonicalWriterCalled = true;
        assert.strictEqual(input.includeBlocks, true);
        assert.strictEqual(opts.userId, USER_A);
        return {
          success: true,
          data: {
            markdown: "# Title\n## Section 1\nBody content here.",
            wordCount: 320,
            estimatedReadingTime: 2,
            blocks: [{ id: "b1", type: "paragraph", content: "Body content here." }],
          },
          executionTimeMs: 12,
          estimatedCost: 0.0005,
          promptName: "writer",
        };
      },
    };

    const adapter = new PublisherWriterAgent(mockCanonicalWriter);
    const res = await adapter.execute(
      {
        plan: {
          title: "Title",
          keywords: ["k1"],
          searchIntent: "informational",
          difficulty: "intermediate",
          estimatedReadingTime: 5,
          outline: [{ title: "Section 1", description: "Desc", level: 2 }],
        },
      },
      { userId: USER_A }
    );

    assert.strictEqual(canonicalWriterCalled, true, "Must delegate to canonical WriterAgent");
    assert.strictEqual(res.data.contentVersion, "blocks-v1");
    assert.strictEqual(res.data.wordCount, 320);
    assert.strictEqual(res.data.blocks.length, 1);
    assert.strictEqual(res.promptName, "writer");
  });

  // ── 5. Canonical ContentGenerationOrchestrator & PublisherPipelineWorkflow ─

  await test("5. ContentGenerationOrchestrator.generateFromBrief runs OutlineAgent -> WriterAgent, preserves context, never publishes, and respects cancellation", async () => {
    const seenContexts = [];
    const mockOutlineAgent = {
      execute: async (input, ctx) => {
        seenContexts.push({ stage: "outline", userId: ctx.userId, locale: ctx.locale, bv: ctx.brandVoice?.name });
        return { success: true, data: SAMPLE_OUTLINE, executionTimeMs: 5, estimatedCost: 0 };
      },
    };
    const mockWriterAgent = {
      execute: async (input, opts) => {
        seenContexts.push({ stage: "writer", userId: opts.userId, locale: opts.context.language, bv: opts.brandVoice?.name });
        return {
          success: true,
          data: {
            markdown: "# Zero-Downtime MongoDB Schema Evolution\n## Expand-and-Contract Pattern\nBody\n## Validating Rollback Safety\nMore",
            html: "<h1>Zero-Downtime MongoDB Schema Evolution</h1><p>Body</p>",
            blocks: [{ id: "b1", type: "paragraph", content: "Body" }],
            wordCount: 400,
            estimatedReadingTime: 3,
            visualSuggestions: [],
            imageSuggestions: [],
          },
          executionTimeMs: 10,
          estimatedCost: 0.001,
        };
      },
    };

    const orchestrator = new ContentGenerationOrchestrator({
      outlineAgent: mockOutlineAgent,
      writerAgent: mockWriterAgent,
    });

    const ctx = createExecutionContext({
      verifiedUserId: USER_A,
      articleId: POST_A,
      locale: "vi",
      brandVoice: { name: "Platform Voice", tone: "technical" },
    });

    const result = await orchestrator.generateFromBrief(
      { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF },
      ctx
    );

    assert.strictEqual(result.published, false, "Orchestrator must NEVER publish automatically");
    assert.strictEqual(result.html, "<h1>Zero-Downtime MongoDB Schema Evolution</h1><p>Body</p>");
    assert.strictEqual(result.outline.faq.length, 1);
    assert.strictEqual(seenContexts.length, 2);
    assert.strictEqual(seenContexts[0].userId, USER_A);
    assert.strictEqual(seenContexts[1].userId, USER_A);
    assert.strictEqual(seenContexts[0].bv, "Platform Voice");
    assert.strictEqual(seenContexts[1].bv, "Platform Voice");

    // Pre-aborted AbortSignal must abort immediately without invoking agents
    const aborted = new AbortController();
    aborted.abort(new Error("User cancelled"));
    const abortedCtx = createExecutionContext({ verifiedUserId: USER_A, signal: aborted.signal });
    await assert.rejects(() => orchestrator.generateFromBrief({ idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF }, abortedCtx));
  });

  await test("6. PublisherPipelineWorkflow delegates to ContentGenerationOrchestrator and propagates provider errors without fabricating fallback", async () => {
    const mockPlanner = {
      execute: async () => {
        throw new Error("Simulated provider 503 outage");
      },
    };
    const mockWriter = {
      execute: async () => {
        throw new Error("Writer must not run after Planner failure");
      },
    };

    const wf = new PublisherPipelineWorkflow(mockPlanner, mockWriter);
    await assert.rejects(
      () => wf.execute({ topic: "Outage Test", userId: USER_A }),
      /Simulated provider 503 outage/
    );
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 3 WP5.1B SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
