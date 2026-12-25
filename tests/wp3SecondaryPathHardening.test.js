/**
 * =============================================================================
 *  WP3.4 FOLLOW-UP: SECONDARY PROVIDER PATH HARDENING TEST SUITE
 *  tests/wp3SecondaryPathHardening.test.js
 *
 *  Deterministic tests with mocked providers (zero real Gemini API calls).
 *  Run: node -r ts-node/register tests/wp3SecondaryPathHardening.test.js
 * =============================================================================
 */

const assert = require("assert");
const {
  aiExecutionFacade,
  aiConcurrencyLimiter,
  ConcurrencyLimitError,
} = require("../ai/execution");
const { providerRegistry, AIError } = require("../ai/provider");
const { promptRegistry } = require("../ai/prompt");
const { aiLogger } = require("../ai/telemetry");
const { briefGeneratorService } = require("../ai/content-studio/brief-generator");
const { outlineGeneratorService } = require("../ai/content-studio/outline-generator");
const { ideaGeneratorService } = require("../ai/content-studio/idea-generator");
const { contentInventoryService } = require("../ai/content-studio/content-inventory.service");
const contentAnalyzer = require("../services/aiContentEnhancement/contentAnalyzer");
const imagePlannerPlugin = require("../services/aiContentEnhancement/plugins/imagePlannerPlugin");
const aiImagePlannerService = require("../services/aiContentEnhancement/image-planner/AIImagePlannerService");
const { aiMermaidGeneratorService } = require("../services/aiContentEnhancement/diagram/mermaid-generator/AIMermaidGeneratorService");
const aiSuggestionService = require("../services/aiSuggestion.services");
const aiSemanticSearchService = require("../services/aiSemanticSearch.services");
const { MediaAsset } = require("../models");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    passed++;
  } catch (err) {
    console.error(`  \x1b[31m✗\x1b[0m ${name}`);
    console.error(`    ${err.stack || err.message}`);
    failed++;
  }
}

async function run() {
  console.log("\n=== WP3.4 Follow-up: Secondary Provider Path Hardening Tests ===\n");

  const origProviders = providerRegistry.list();
  for (const id of origProviders) providerRegistry.unregister(id);

  const origFacadeExecute = aiExecutionFacade.execute;
  const origInspectInventory = contentInventoryService.inspectInventory;
  const origPromptGet = promptRegistry.get;
  const origAiLog = aiLogger.log;
  const origMediaFind = MediaAsset.find;

  aiLogger.log = async () => {};
  contentInventoryService.inspectInventory = async (topic) => ({
    topic,
    matchedArticles: [],
    allInventoryCount: 0,
    allCategories: [],
    intelligence: {
      existingCount: 0,
      summary: "ok",
      coveredTopics: [],
      recommendedGaps: [],
      clusters: [],
      internalLinkOpportunities: [],
    },
  });

  const sampleIdea = {
    id: "idea-1",
    title: "Redis Caching Guide",
    hook: "Master Redis in production",
    contentType: "guide",
    category: "Backend",
    targetAudience: "Backend Engineers",
    difficulty: "intermediate",
    searchIntent: "informational",
    keywords: ["redis", "caching"],
  };
  const sampleBrief = {
    targetAudience: ["Backend Engineers"],
    tone: "Technical",
    length: "Medium — 1,500–2,500 words",
    category: "Backend",
    objective: "Explain",
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Content Studio — Non-fallback errors MUST NOT invoke direct fallback
    // -------------------------------------------------------------------------
    await test("SP1. Content Studio (brief/outline/idea) does NOT invoke fallback on ConcurrencyLimitError", async () => {
      let directCalls = 0;
      providerRegistry.register({
        id: "mock-sp",
        async generate() { directCalls++; throw new Error("unexpected"); },
        async generateJSON() { directCalls++; return { data: {} }; },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      aiExecutionFacade.execute = async () => ({
        success: false,
        error: new ConcurrencyLimitError("Busy", "user", 5),
      });

      await assert.rejects(
        () => briefGeneratorService.generate({ idea: sampleIdea }, { userId: "u1" }),
        (err) => err instanceof ConcurrencyLimitError && err.status === 429
      );
      await assert.rejects(
        () => outlineGeneratorService.generateOutline({ idea: sampleIdea, contentBrief: sampleBrief }, { userId: "u1" }),
        (err) => err instanceof ConcurrencyLimitError && err.status === 429
      );
      await assert.rejects(
        () => ideaGeneratorService.generate({ topic: "Redis", contentGoal: "seo", numberOfIdeas: 5 }, { userId: "u1" }),
        (err) => err instanceof ConcurrencyLimitError && err.status === 429
      );
      assert.strictEqual(directCalls, 0, "Direct fallback must NEVER run on ConcurrencyLimitError");
    });

    await test("SP2. Content Studio does NOT invoke fallback on quota_exceeded, auth_error, or cancelled", async () => {
      let directCalls = 0;
      providerRegistry.register({
        id: "mock-sp",
        async generate() { directCalls++; throw new Error("unexpected"); },
        async generateJSON() { directCalls++; return { data: {} }; },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      for (const nonFallbackErr of [
        new AIError("Daily quota exhausted", "quota_exceeded", false),
        new AIError("Invalid API key", "auth_error", false),
        new AIError("Cancelled", "cancelled", false),
      ]) {
        aiExecutionFacade.execute = async () => {
          throw nonFallbackErr;
        };
        await assert.rejects(
          () => briefGeneratorService.generate({ idea: sampleIdea }, { userId: "u1" }),
          (err) => err === nonFallbackErr
        );
      }
      assert.strictEqual(directCalls, 0);
    });

    await test("SP3. Content Studio eligible transient fallback uses governed concurrency + retry policy", async () => {
      aiConcurrencyLimiter.reset();
      aiExecutionFacade.execute = async () => {
        throw new AIError("503 temporary outage", "service_unavailable", true);
      };

      let calls = 0;
      let observedActive = 0;
      let observedUserActive = 0;

      providerRegistry.register({
        id: "mock-sp",
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          calls++;
          observedActive = aiConcurrencyLimiter.getSnapshot().globalActive;
          observedUserActive = aiConcurrencyLimiter.getSnapshot().byUser["u-fallback"] || 0;
          if (calls === 1) {
            throw new AIError("503 retry once", "service_unavailable", true);
          }
          return {
            data: sampleBrief,
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const result = await briefGeneratorService.generate({ idea: sampleIdea }, { userId: "u-fallback" });
      assert.strictEqual(result.tone, "Technical");
      assert.strictEqual(calls, 2, "Fallback must run through retry policy (1 retry on transient 503)");
      assert.strictEqual(observedActive, 1, "Must acquire strictly 1 concurrency permit");
      assert.strictEqual(observedUserActive, 1, "Must propagate userId to per-user concurrency");
      assert.strictEqual(aiConcurrencyLimiter.getSnapshot().globalActive, 0, "Permit must be released");
    });

    // -------------------------------------------------------------------------
    // 2. Secondary Direct Provider Callers — Concurrency, userId & Internal Calls
    // -------------------------------------------------------------------------
    await test("SP4. Secondary direct callers acquire strictly 1 permit and release cleanly", async () => {
      aiConcurrencyLimiter.reset();
      let maxObserved = 0;
      let observedUsers = [];

      providerRegistry.register({
        id: "mock-sp",
        async generate(msgs) {
          const snap = aiConcurrencyLimiter.getSnapshot();
          maxObserved = Math.max(maxObserved, snap.globalActive);
          observedUsers.push(Object.keys(snap.byUser));
          const text = String(msgs[msgs.length - 1].content);
          if (text.includes("search query expansion")) {
            return { text: '["redis", "cache"]', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          }
          if (text.includes("Mermaid") || String(msgs[0].content).includes("Mermaid")) {
            return { text: "flowchart TD\nA-->B", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          }
          if (text.includes("visual image search query")) {
            return { text: '{"searchQuery":"redis server","altText":"Redis architecture"}', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          }
          return { text: '{"topic":"Redis","keyThemes":["caching"]}', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        },
        async generateJSON() {
          const snap = aiConcurrencyLimiter.getSnapshot();
          maxObserved = Math.max(maxObserved, snap.globalActive);
          observedUsers.push(Object.keys(snap.byUser));
          return {
            data: { searchQueries: ["redis"], keywords: ["cache"] },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      // Internal call without userId (contentAnalyzer) -> global permit only, no fake userId
      const ctxRes = await contentAnalyzer._extractContext("Redis is fast.");
      assert.strictEqual(ctxRes.topic, "Redis");

      // Internal call without userId (imagePlannerPlugin)
      const visRes = await imagePlannerPlugin._generateVisualQuery("Redis", "In-memory cache");
      assert.strictEqual(visRes.searchQuery, "redis server");

      // Mermaid generator (verifies provider.generate fix + concurrency)
      const diagRes = await aiMermaidGeneratorService.generate({
        sectionHeading: "Architecture",
        sectionContent: "Client talks to API",
        articleContext: "Redis guide",
        selectedDiagramType: "flowchart",
      });
      assert((diagRes.code || diagRes.mermaidCode || "").startsWith("flowchart TD"));

      // User-facing semantic search expansion with userId
      const terms = await aiSemanticSearchService.expandQuery("redis", { userId: "u-sem" });
      assert.deepStrictEqual(terms, ["redis", "cache"]);

      // User-facing aiSuggestionService with userId
      promptRegistry.get = async () => ({ system: "sys", user: "u", metadata: {} });
      MediaAsset.find = () => ({ lean: async () => [] });
      const suggestions = await aiSuggestionService.suggestImages("u-sug", "Redis caching architecture");
      assert(Array.isArray(suggestions));

      assert.strictEqual(maxObserved, 1, "No duplicate permit acquisition");
      assert.deepStrictEqual(observedUsers[0], [], "Internal calls must not invent a userId");
      assert.deepStrictEqual(observedUsers[3], ["u-sem"], "Semantic search must propagate userId");
      assert.deepStrictEqual(observedUsers[4], ["u-sug"], "Suggestion service must propagate userId");
      assert.strictEqual(aiConcurrencyLimiter.getSnapshot().globalActive, 0);
    });

    await test("SP5. AIImagePlannerService treats default 'system' as internal (no fake user bucket) and respects global cap", async () => {
      aiConcurrencyLimiter.reset();
      let observedByUser = null;

      providerRegistry.register({
        id: "mock-sp",
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          observedByUser = aiConcurrencyLimiter.getSnapshot().byUser;
          return {
            data: {
              articleTopic: "Redis",
              totalSuggestions: 1,
              suggestions: [
                {
                  heading: "Overview",
                  position: 0,
                  type: "section-header",
                  query: "redis architecture",
                  alt: "Redis architecture",
                  priority: "high",
                  reason: "Visualizes flow",
                },
              ],
            },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const plan = await aiImagePlannerService.plan({
        title: "Redis",
        markdownContent: "## Overview\nRedis is an in-memory key-value data store used for caching.",
      });
      assert.strictEqual(plan.articleTopic, "Redis");
      assert.deepStrictEqual(observedByUser, {}, "Internal 'system' default must not create a fake per-user bucket");
      assert.strictEqual(aiConcurrencyLimiter.getSnapshot().globalActive, 0);
    });

    await test("SP6. Semantic search rethrows ConcurrencyLimitError instead of silently falling back", async () => {
      aiConcurrencyLimiter.reset();
      // Exhaust user's ai_text concurrency slots (default 4)
      const p1 = aiConcurrencyLimiter.acquire({ userId: "u-sat", workload: "ai_text" });
      const p2 = aiConcurrencyLimiter.acquire({ userId: "u-sat", workload: "ai_text" });
      const p3 = aiConcurrencyLimiter.acquire({ userId: "u-sat", workload: "ai_text" });
      const p4 = aiConcurrencyLimiter.acquire({ userId: "u-sat", workload: "ai_text" });

      try {
        await assert.rejects(
          () => aiSemanticSearchService.expandQuery("redis", { userId: "u-sat" }),
          (err) => err instanceof ConcurrencyLimitError && err.status === 429
        );
      } finally {
        p1.release();
        p2.release();
        p3.release();
        p4.release();
      }
    });
  } finally {
    aiExecutionFacade.execute = origFacadeExecute;
    contentInventoryService.inspectInventory = origInspectInventory;
    promptRegistry.get = origPromptGet;
    aiLogger.log = origAiLog;
    MediaAsset.find = origMediaFind;
    providerRegistry.unregister("mock-sp");
    aiConcurrencyLimiter.reset();
  }

  console.log(`\n=== WP3.4 Secondary Hardening Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
