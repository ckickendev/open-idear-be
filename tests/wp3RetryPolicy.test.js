/**
 * =============================================================================
 *  WP3.2 UNIFIED RETRY, FAILOVER & STREAMING GOVERNANCE TEST SUITE
 *  tests/wp3RetryPolicy.test.js
 *
 *  Run: node -r ts-node/register tests/wp3RetryPolicy.test.js
 * =============================================================================
 */

const assert = require("assert");
const { z } = require("zod");
const {
  classifyAIError,
  extractRetryAfterMs,
  executeWithRetryPolicy,
} = require("../ai/execution/retryPolicy");
const { ExecutionPipeline } = require("../ai/execution/pipeline");
const { ExecutionFacade } = require("../ai/execution/facade");
const {
  JsonSelfHealingMiddleware,
  RetryMiddleware,
} = require("../ai/execution/middleware");
const { ExecutionContextContainer } = require("../ai/execution/context");
const { providerRegistry, FallbackStrategy, AIError } = require("../ai/provider");
const { promptRegistry } = require("../ai/prompt");
const { aiLogger } = require("../ai/telemetry");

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
  console.log("\n=== WP3.2 Unified Retry, Failover & Streaming Tests ===\n");

  // ---------------------------------------------------------------------------
  // 1. Error Classification & Retry-After Extraction
  // ---------------------------------------------------------------------------
  await test("R1. Classifies temporary 429 vs permanent daily/billing quota exhaustion", () => {
    const temp429 = classifyAIError({
      status: 429,
      message: "429 Too Many Requests: RPM limit exceeded",
      headers: { "retry-after": "3" },
    });
    assert.strictEqual(temp429.category, "rate_limited");
    assert.strictEqual(temp429.retryable, true);
    assert.strictEqual(temp429.failoverEligible, true);
    assert.strictEqual(temp429.retryAfterMs, 3000);

    const dailyQuota = classifyAIError({
      status: 429,
      message: "429 Too Many Requests",
      errorDetails: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }],
        },
        {
          "@type": "type.googleapis.com/google.rpc.RetryInfo",
          retryDelay: "41s",
        },
      ],
    });
    assert.strictEqual(dailyQuota.category, "quota_exceeded");
    assert.strictEqual(dailyQuota.retryable, false);
    assert.strictEqual(dailyQuota.failoverEligible, false);

    assert.strictEqual(
      extractRetryAfterMs({ errorDetails: [{ retryDelay: "12s" }] }),
      12000
    );
  });

  await test("R2. Classifies 400/401/403 as permanent, 5xx/timeout/network as retryable, 404 as failover-only", () => {
    const err400 = classifyAIError({ status: 400, message: "Bad request" });
    assert.strictEqual(err400.retryable, false);
    assert.strictEqual(err400.failoverEligible, false);

    const err401 = classifyAIError({ status: 401, message: "Invalid API key" });
    assert.strictEqual(err401.retryable, false);
    assert.strictEqual(err401.failoverEligible, false);

    const err403 = classifyAIError({ status: 403, message: "Forbidden" });
    assert.strictEqual(err403.retryable, false);

    const err404 = classifyAIError({ status: 404, message: "Model not found" });
    assert.strictEqual(err404.retryable, false);
    assert.strictEqual(err404.failoverEligible, true);

    const err503 = classifyAIError({ status: 503, message: "Service Unavailable" });
    assert.strictEqual(err503.retryable, true);
    assert.strictEqual(err503.failoverEligible, true);

    const errTimeout = classifyAIError({ code: "ETIMEDOUT", message: "Request timed out" });
    assert.strictEqual(errTimeout.retryable, true);

    const errNet = classifyAIError({ code: "ECONNRESET", message: "socket hang up" });
    assert.strictEqual(errNet.retryable, true);
  });

  // ---------------------------------------------------------------------------
  // 2. Retry Policy Execution Controls
  // ---------------------------------------------------------------------------
  await test("R3. Retries on temporary 429, 5xx, and timeout, then succeeds", async () => {
    let calls = 0;
    const res = await executeWithRetryPolicy(
      async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
        if (calls === 2) throw Object.assign(new Error("503 Overloaded"), { status: 503 });
        return "ok";
      },
      { maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20 }
    );
    assert.strictEqual(res.value, "ok");
    assert.strictEqual(calls, 3);
    assert.strictEqual(res.retryCount, 2);
  });

  await test("R4. Does NOT retry permanent 400, 401, or billing/daily quota exhaustion", async () => {
    for (const err of [
      Object.assign(new Error("400 Invalid Argument"), { status: 400 }),
      Object.assign(new Error("401 Unauthorized"), { status: 401 }),
      new AIError("Daily quota exhausted", "quota_exceeded", false),
    ]) {
      let calls = 0;
      await assert.rejects(() =>
        executeWithRetryPolicy(
          async () => {
            calls++;
            throw err;
          },
          { maxAttempts: 3, initialDelayMs: 5 }
        )
      );
      assert.strictEqual(calls, 1, `Expected strictly 1 attempt for ${err.message}, got ${calls}`);
    }
  });

  await test("R5. Respects Retry-After delay and enforces maxAttempts", async () => {
    let calls = 0;
    const t0 = Date.now();
    await assert.rejects(() =>
      executeWithRetryPolicy(
        async () => {
          calls++;
          throw Object.assign(new Error("429 rate limited"), {
            status: 429,
            retryAfterMs: 40,
          });
        },
        { maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 100, maxTotalDurationMs: 2000 }
      )
    );
    const elapsed = Date.now() - t0;
    assert.strictEqual(calls, 3);
    assert(elapsed >= 70, `Expected Retry-After (~80ms total) to be respected, elapsed=${elapsed}ms`);
  });

  await test("R6. Cancels immediately during backoff when AbortSignal fires", async () => {
    const ac = new AbortController();
    let calls = 0;
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 30);

    await assert.rejects(
      () =>
        executeWithRetryPolicy(
          async () => {
            calls++;
            throw Object.assign(new Error("503 unavailable"), { status: 503 });
          },
          { maxAttempts: 3, initialDelayMs: 5000, maxDelayMs: 5000, signal: ac.signal }
        ),
      (err) => err instanceof AIError && err.code === "cancelled"
    );
    const elapsed = Date.now() - t0;
    assert.strictEqual(calls, 1);
    assert(elapsed < 500, `Expected immediate abort during backoff, elapsed=${elapsed}ms`);
  });

  await test("R7. Enforces maxTotalDurationMs budget without overshooting", async () => {
    let calls = 0;
    await assert.rejects(() =>
      executeWithRetryPolicy(
        async () => {
          calls++;
          throw Object.assign(new Error("503 unavailable"), { status: 503 });
        },
        { maxAttempts: 5, initialDelayMs: 150, maxDelayMs: 300, maxTotalDurationMs: 120 }
      )
    );
    assert.strictEqual(calls, 1, "Should stop immediately when next backoff exceeds remaining total duration");
  });

  // ---------------------------------------------------------------------------
  // 3. ExecutionPipeline — Zero Nested Retries, Bounded Failover & Self-Healing
  // ---------------------------------------------------------------------------
  const origProviders = providerRegistry.list();
  for (const id of origProviders) providerRegistry.unregister(id);

  const makeContext = (overrides = {}) => {
    const ctx = new ExecutionContextContainer({
      id: "exec-wp3-test",
      scope: "planner",
      promptName: "planner",
      promptVersion: "v1",
      input: {},
      messages: [{ role: "user", content: "hello" }],
      startTime: Date.now(),
      featureId: "seo_outline",
      ...overrides,
    });
    ctx.responseFormat = overrides.responseFormat || "text";
    ctx.model = overrides.model || "fast";
    ctx.policy = {
      name: "TestPolicy",
      scope: "planner",
      allowedModels: ["fast", "gemini-3.5-flash-lite", "gemini-3-flash-preview"],
      maxAttempts: 2,
      initialDelayMs: 5,
      backoffMultiplier: 2,
      timeoutMs: 5000,
      budgetCap: 1,
      allowStreaming: false,
      ...(overrides.policy || {}),
    };
    if (overrides.schema) ctx.schema = overrides.schema;
    if (overrides.signal) ctx.signal = overrides.signal;
    return ctx;
  };

  try {
    await test("F1. ExecutionPipeline eliminates nested retries: max 2 retries + 1 failover = 3 total calls", async () => {
      const modelsCalled = [];
      providerRegistry.register({
        id: "mock-primary",
        async generate(_msgs, opts) {
          modelsCalled.push(opts.model);
          throw new AIError("503 overloaded", "service_unavailable", true, undefined, undefined, 503);
        },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const pipeline = new ExecutionPipeline().use(new RetryMiddleware());
      const res = await pipeline.run(makeContext());

      assert.strictEqual(res.success, false);
      assert.strictEqual(modelsCalled.length, 3, `Expected 2 primary + 1 failover = 3 calls, got ${modelsCalled.length}`);
      assert.strictEqual(modelsCalled[0], modelsCalled[1], "Attempts 1-2 must hit primary model");
      assert.notStrictEqual(modelsCalled[2], modelsCalled[0], "Attempt 3 must be 1 bounded failover model");
    });

    await test("F2. ExecutionPipeline succeeds on 1st failover model when primary returns 404 model_not_found", async () => {
      const modelsCalled = [];
      providerRegistry.register({
        id: "mock-primary",
        async generate(_msgs, opts) {
          modelsCalled.push(opts.model);
          if (modelsCalled.length === 1) {
            throw new AIError("404 model deprecated", "model_not_found", false, undefined, undefined, 404);
          }
          return { text: "fallback-ok", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const pipeline = new ExecutionPipeline();
      const res = await pipeline.run(makeContext());
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.content, "fallback-ok");
      assert.strictEqual(modelsCalled.length, 2, "404 should not retry same model; 1 primary + 1 failover = 2 calls");
    });

    await test("F3. Permanent 400 stops BOTH retry and failover (strictly 1 call)", async () => {
      let calls = 0;
      providerRegistry.register({
        id: "mock-primary",
        async generate() {
          calls++;
          throw new AIError("400 bad request", "invalid_request", false, undefined, undefined, 400);
        },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const pipeline = new ExecutionPipeline();
      const res = await pipeline.run(makeContext());
      assert.strictEqual(res.success, false);
      assert.strictEqual(calls, 1);
    });

    await test("F4. JsonSelfHealingMiddleware performs strictly 1 repair call (1 initial + 1 repair = 2 calls)", async () => {
      let calls = 0;
      providerRegistry.register({
        id: "mock-primary",
        async generate() { throw new Error("unused"); },
        async generateJSON() {
          calls++;
          if (calls === 1) {
            return { data: { wrongField: true }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
          }
          return { data: { title: "Fixed Title" }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const pipeline = new ExecutionPipeline().use(new JsonSelfHealingMiddleware());
      const res = await pipeline.run(
        makeContext({
          responseFormat: "json",
          schema: z.object({ title: z.string() }),
        })
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.data.title, "Fixed Title");
      assert.strictEqual(calls, 2);
    });

    await test("F5. FallbackStrategy stops provider failover on permanent 400 and fails over on 503", async () => {
      providerRegistry.unregister("mock-primary");
      let p1Calls = 0;
      let p2Calls = 0;
      providerRegistry.register({
        id: "p1",
        async generate() { p1Calls++; throw new AIError("400 bad", "invalid_request", false, undefined, undefined, 400); },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });
      providerRegistry.register({
        id: "p2",
        async generate() { p2Calls++; return { text: "from-p2", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const fs = new FallbackStrategy();
      await assert.rejects(() => fs.executeWithFallback((p) => p.generate([])));
      assert.strictEqual(p1Calls, 1);
      assert.strictEqual(p2Calls, 0, "Permanent 400 must not fail over to p2");

      // Now 503 on p1 -> should fail over to p2
      providerRegistry.register({
        id: "p1",
        async generate() { p1Calls++; throw new AIError("503 down", "service_unavailable", true, undefined, undefined, 503); },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });
      const ok = await fs.executeWithFallback((p) => p.generate([]));
      assert.strictEqual(ok.text, "from-p2");
      assert.strictEqual(p2Calls, 1);

      providerRegistry.unregister("p1");
      providerRegistry.unregister("p2");
    });

    // ---------------------------------------------------------------------------
    // 4. Streaming Tests (ExecutionFacade.executeStream)
    // ---------------------------------------------------------------------------
    const origPromptGet = promptRegistry.get;
    const origPromptVer = promptRegistry.getActiveVersion;
    const origAiLog = aiLogger.log;
    promptRegistry.getActiveVersion = () => "v1";
    promptRegistry.get = async () => ({
      system: "You are a writer.",
      user: "Write about {{topic}}",
      metadata: {},
    });
    aiLogger.log = async () => {};

    try {
      await test("S1. Stream retries before first token on transient connect error with zero duplicates", async () => {
        let connectCalls = 0;
        providerRegistry.register({
          id: "mock-stream",
          async generate() { throw new Error("unused"); },
          async generateJSON() { throw new Error("unused"); },
          async *stream() {
            connectCalls++;
            if (connectCalls === 1) {
              throw new AIError("503 connect failed", "service_unavailable", true, undefined, undefined, 503);
            }
            yield "Hello ";
            yield "World";
            return { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
          },
        });

        const facade = new ExecutionFacade();
        const chunks = [];
        for await (const c of facade.executeStream({
          scope: "writer",
          promptName: "writer",
          input: { topic: "AI" },
          defaultModel: "fast",
        })) {
          chunks.push(c);
        }
        assert.strictEqual(connectCalls, 2);
        assert.deepStrictEqual(chunks, ["Hello ", "World"]);
      });

      await test("S2. Stream failure AFTER first token stops immediately without retrying or duplicating tokens", async () => {
        let streamCalls = 0;
        providerRegistry.register({
          id: "mock-stream",
          async generate() { throw new Error("unused"); },
          async generateJSON() { throw new Error("unused"); },
          async *stream() {
            streamCalls++;
            yield "FirstChunk";
            throw new AIError("503 mid-stream drop", "service_unavailable", true, undefined, undefined, 503);
          },
        });

        const facade = new ExecutionFacade();
        const chunks = [];
        await assert.rejects(async () => {
          for await (const c of facade.executeStream({
            scope: "writer",
            promptName: "writer",
            input: { topic: "AI" },
            defaultModel: "fast",
          })) {
            chunks.push(c);
          }
        }, /mid-stream drop/i);

        assert.strictEqual(streamCalls, 1, "Must NEVER retry after first token was delivered");
        assert.deepStrictEqual(chunks, ["FirstChunk"]);
      });

      await test("S3. Stream client disconnect aborts upstream and cleans up generator", async () => {
        let cleanedUp = false;
        const ac = new AbortController();

        providerRegistry.register({
          id: "mock-stream",
          async generate() { throw new Error("unused"); },
          async generateJSON() { throw new Error("unused"); },
          async *stream(_msgs, opts) {
            try {
              yield "Chunk1";
              await new Promise((r) => setTimeout(r, 200));
              if (opts.signal?.aborted) {
                throw new AIError("Stream cancelled", "cancelled", false);
              }
              yield "Chunk2";
              return { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
            } finally {
              cleanedUp = true;
            }
          },
        });

        const facade = new ExecutionFacade();
        const chunks = [];
        await assert.rejects(async () => {
          for await (const c of facade.executeStream({
            scope: "writer",
            promptName: "writer",
            input: { topic: "AI" },
            defaultModel: "fast",
            signal: ac.signal,
          })) {
            chunks.push(c);
            ac.abort();
          }
        }, (err) => err instanceof AIError && err.code === "cancelled");

        assert.deepStrictEqual(chunks, ["Chunk1"]);
        assert.strictEqual(cleanedUp, true, "Generator finally block must run on disconnect");
      });

      await test("S4. Stream timeout aborts cleanly and releases resources", async () => {
        let cleanedUp = false;
        providerRegistry.register({
          id: "mock-stream",
          async generate() { throw new Error("unused"); },
          async generateJSON() { throw new Error("unused"); },
          async *stream(_msgs, opts) {
            try {
              yield "Start";
              await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, 2000);
                opts.signal?.addEventListener("abort", () => {
                  clearTimeout(t);
                  reject(new AIError("aborted", "cancelled", false));
                });
              });
              return { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            } finally {
              cleanedUp = true;
            }
          },
        });

        const facade = new ExecutionFacade();
        await assert.rejects(async () => {
          for await (const _c of facade.executeStream({
            scope: "writer",
            promptName: "writer",
            input: { topic: "AI" },
            defaultModel: "fast",
            timeoutMsOverride: 50,
          })) {
            // consume
          }
        }, (err) => err instanceof AIError && err.code === "timeout");

        assert.strictEqual(cleanedUp, true, "Stream timeout must release generator resources");
      });
    } finally {
      promptRegistry.get = origPromptGet;
      promptRegistry.getActiveVersion = origPromptVer;
      aiLogger.log = origAiLog;
      providerRegistry.unregister("mock-stream");
    }
  } finally {
    providerRegistry.unregister("mock-primary");
  }

  console.log(`\n=== WP3.2 Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
