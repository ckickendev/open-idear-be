/**
 * =============================================================================
 *  WP3.4 AI CONCURRENCY LIMITER TEST SUITE
 *  tests/wp3ConcurrencyLimiter.test.js
 *
 *  Deterministic tests with controlled promises & mocked providers.
 *  Run: node -r ts-node/register tests/wp3ConcurrencyLimiter.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const TEST_SECRET = "wp3-4-concurrency-test-secret-2026";
process.env.SECRET_KEY = TEST_SECRET;

const {
  AIConcurrencyLimiter,
  ConcurrencyLimitError,
  aiConcurrencyLimiter,
} = require("../ai/execution/concurrencyLimiter");
const {
  executeWithRetryPolicy,
  executeProviderWithPolicy,
} = require("../ai/execution/retryPolicy");
const { ExecutionPipeline } = require("../ai/execution/pipeline");
const { ExecutionFacade } = require("../ai/execution/facade");
const { ExecutionContextContainer } = require("../ai/execution/context");
const { providerRegistry, AIError } = require("../ai/provider");
const { promptRegistry } = require("../ai/prompt");
const { aiLogger } = require("../ai/telemetry");
const { User } = require("../models");
const AIController = require("../controllers/ai.controller");
const { defaultRateLimitStore } = require("../middlewares/aiRateLimit.middleware");

let passed = 0;
let failed = 0;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

function httpRequest(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, body: data, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  console.log("\n=== WP3.4 AI Concurrency Limiter Tests ===\n");

  // ---------------------------------------------------------------------------
  // 1. Global, Per-User, Workload Caps & Idempotent Release
  // ---------------------------------------------------------------------------
  await test("C1. Enforces global cap and rejects immediately with 429 ConcurrencyLimitError", () => {
    const lim = new AIConcurrencyLimiter({ maxGlobal: 2, maxPerUser: 2 });
    const p1 = lim.acquire({ userId: "u1", workload: "ai_text" });
    const p2 = lim.acquire({ userId: "u2", workload: "ai_text" });

    assert.strictEqual(lim.getSnapshot().globalActive, 2);
    assert.throws(
      () => lim.acquire({ userId: "u3", workload: "ai_text" }),
      (err) => err instanceof ConcurrencyLimitError && err.status === 429 && err.code === "CONCURRENCY_LIMIT_EXCEEDED" && err.scope === "global"
    );

    p1.release();
    p1.release(); // idempotent double-release must not decrement twice
    assert.strictEqual(lim.getSnapshot().globalActive, 1);
    p2.release();
    assert.strictEqual(lim.getSnapshot().globalActive, 0);
  });

  await test("C2. Enforces per-user cap so one user cannot monopolize global slots; other users succeed", () => {
    const lim = new AIConcurrencyLimiter({ maxGlobal: 5, maxPerUser: 2 });
    const p1 = lim.acquire({ userId: "u1", workload: "ai_text" });
    const p2 = lim.acquire({ userId: "u1", workload: "ai_text" });

    assert.throws(
      () => lim.acquire({ userId: "u1", workload: "ai_text" }),
      (err) => err instanceof ConcurrencyLimitError && err.scope === "user"
    );

    // Different user u2 is unaffected
    const p3 = lim.acquire({ userId: "u2", workload: "ai_text" });
    assert.strictEqual(lim.getSnapshot().globalActive, 3);
    assert.strictEqual(lim.getSnapshot().byUser.u1, 2);
    assert.strictEqual(lim.getSnapshot().byUser.u2, 1);

    p1.release();
    p2.release();
    p3.release();
    assert.strictEqual(lim.getSnapshot().globalActive, 0);
  });

  await test("C3. Enforces workload-specific caps independently", () => {
    const lim = new AIConcurrencyLimiter({
      maxGlobal: 10,
      maxPerUser: 5,
      workloads: {
        ai_text: { maxGlobal: 5, maxPerUser: 3 },
        ai_stream: { maxGlobal: 2, maxPerUser: 1 },
        ai_image_gen: { maxGlobal: 1, maxPerUser: 1 },
        ai_background: { maxGlobal: 1, maxPerUser: 1 },
      },
    });

    const imgPermit = lim.acquire({ userId: "u1", workload: "ai_image_gen" });
    assert.throws(
      () => lim.acquire({ userId: "u2", workload: "ai_image_gen" }),
      (err) => err instanceof ConcurrencyLimitError && err.scope === "workload"
    );

    // ai_text still has capacity
    const textPermit = lim.acquire({ userId: "u1", workload: "ai_text" });
    assert.strictEqual(lim.getSnapshot().globalActive, 2);

    imgPermit.release();
    textPermit.release();
    assert.strictEqual(lim.getSnapshot().globalActive, 0);
  });

  // ---------------------------------------------------------------------------
  // 2. Permit Lifecycle: Success, Error, Timeout, AbortSignal & Retry Backoff
  // ---------------------------------------------------------------------------
  await test("C4. Releases permit on success, provider error, timeout, and AbortSignal cancellation", async () => {
    const lim = new AIConcurrencyLimiter({ maxGlobal: 2, maxPerUser: 2 });

    // Success
    const ok = await executeProviderWithPolicy(
      async () => {
        assert.strictEqual(lim.getSnapshot().globalActive, 1);
        return "done";
      },
      { userId: "u1", limiter: lim, maxAttempts: 1 }
    );
    assert.strictEqual(ok, "done");
    assert.strictEqual(lim.getSnapshot().globalActive, 0);

    // Permanent provider error
    await assert.rejects(() =>
      executeProviderWithPolicy(
        async () => {
          assert.strictEqual(lim.getSnapshot().globalActive, 1);
          throw new AIError("400 bad", "invalid_request", false, undefined, undefined, 400);
        },
        { userId: "u1", limiter: lim, maxAttempts: 2 }
      )
    );
    assert.strictEqual(lim.getSnapshot().globalActive, 0);

    // Timeout
    await assert.rejects(() =>
      executeProviderWithPolicy(
        async ({ signal }) => {
          assert.strictEqual(lim.getSnapshot().globalActive, 1);
          return await new Promise((_res, rej) => {
            signal.addEventListener("abort", () => rej(new AIError("timed out", "timeout", false)));
          });
        },
        { userId: "u1", limiter: lim, maxAttempts: 1, attemptTimeoutMs: 40, maxTotalDurationMs: 200 }
      )
    );
    assert.strictEqual(lim.getSnapshot().globalActive, 0);

    // AbortSignal cancellation
    const ac = new AbortController();
    const gate = deferred();
    const p = executeProviderWithPolicy(
      async ({ signal }) => {
        assert.strictEqual(lim.getSnapshot().globalActive, 1);
        gate.resolve();
        return await new Promise((_res, rej) => {
          signal.addEventListener("abort", () => rej(new AIError("cancelled", "cancelled", false)));
        });
      },
      { userId: "u1", limiter: lim, maxAttempts: 1, signal: ac.signal }
    );
    await gate.promise;
    ac.abort();
    await assert.rejects(() => p);
    assert.strictEqual(lim.getSnapshot().globalActive, 0);
  });

  await test("C5. Retry attempts do NOT leak permits and backoff does NOT hold permits idle", async () => {
    const lim = new AIConcurrencyLimiter({ maxGlobal: 1, maxPerUser: 1 });
    let activeDuringAttempt1 = 0;
    let activeDuringBackoff = -1;
    let calls = 0;

    const res = await executeWithRetryPolicy(
      async () => {
        calls++;
        if (calls === 1) {
          activeDuringAttempt1 = lim.getSnapshot().globalActive;
          // Schedule a check during the 50ms backoff window
          setTimeout(() => {
            activeDuringBackoff = lim.getSnapshot().globalActive;
          }, 15);
          throw new AIError("503 overloaded", "service_unavailable", true, undefined, undefined, 503);
        }
        assert.strictEqual(lim.getSnapshot().globalActive, 1, "Attempt 2 must reacquire permit");
        return "recovered";
      },
      {
        maxAttempts: 2,
        initialDelayMs: 50,
        maxDelayMs: 100,
        jitterRatio: 0,
        concurrency: { userId: "u1", workload: "ai_text", limiter: lim },
      }
    );

    assert.strictEqual(res.value, "recovered");
    assert.strictEqual(activeDuringAttempt1, 1);
    assert.strictEqual(activeDuringBackoff, 0, "Permit must be released during retry backoff!");
    assert.strictEqual(lim.getSnapshot().globalActive, 0);
  });

  // ---------------------------------------------------------------------------
  // 3. Streaming Permit Lifecycle & Zero Double-Acquisition
  // ---------------------------------------------------------------------------
  const origProviders = providerRegistry.list();
  for (const id of origProviders) providerRegistry.unregister(id);
  const origPromptGet = promptRegistry.get;
  const origPromptVer = promptRegistry.getActiveVersion;
  const origAiLog = aiLogger.log;
  promptRegistry.getActiveVersion = () => "v1";
  promptRegistry.get = async () => ({ system: "sys", user: "{{topic}}", metadata: {} });
  aiLogger.log = async () => {};

  try {
    await test("C6. Streaming holds permit until completion and does NOT double-acquire on pre-token retry", async () => {
      const lim = new AIConcurrencyLimiter({
        maxGlobal: 1,
        maxPerUser: 1,
        workloads: {
          ai_text: { maxGlobal: 1, maxPerUser: 1 },
          ai_stream: { maxGlobal: 1, maxPerUser: 1 },
          ai_image_gen: { maxGlobal: 1, maxPerUser: 1 },
          ai_background: { maxGlobal: 1, maxPerUser: 1 },
        },
      });

      const resumeChunk2 = deferred();
      let attempts = 0;

      providerRegistry.register({
        id: "mock-stream-conc",
        async generate() { throw new Error("unused"); },
        async generateJSON() { throw new Error("unused"); },
        async *stream() {
          attempts++;
          if (attempts === 1) {
            // Verify only 1 permit is held even inside pre-first-token retry
            assert.strictEqual(lim.getSnapshot().globalActive, 1);
            throw new AIError("503 transient", "service_unavailable", true, undefined, undefined, 503);
          }
          yield "Chunk1";
          await resumeChunk2.promise;
          yield "Chunk2";
          return { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
        },
      });

      const facade = new ExecutionFacade();
      const iter = facade.executeStream({
        scope: "writer",
        promptName: "writer",
        input: { topic: "Concurrency" },
        defaultModel: "fast",
        userId: "u-stream",
        concurrencyLimiter: lim,
      });

      const first = await iter.next();
      assert.strictEqual(first.value, "Chunk1");
      // Permit MUST still be held while stream is active!
      assert.strictEqual(lim.getSnapshot().globalActive, 1);
      assert.strictEqual(lim.getSnapshot().byWorkload.ai_stream, 1);

      resumeChunk2.resolve();
      const second = await iter.next();
      assert.strictEqual(second.value, "Chunk2");
      const done = await iter.next();
      assert.strictEqual(done.done, true);

      // Permit MUST be released upon completion
      assert.strictEqual(lim.getSnapshot().globalActive, 0);
    });

    await test("C7. Streaming client disconnect releases permit cleanly", async () => {
      const lim = new AIConcurrencyLimiter({ maxGlobal: 2, maxPerUser: 2 });
      const ac = new AbortController();

      providerRegistry.register({
        id: "mock-stream-conc",
        async generate() { throw new Error("unused"); },
        async generateJSON() { throw new Error("unused"); },
        async *stream(_msgs, opts) {
          yield "Chunk1";
          await new Promise((_r, rej) => {
            opts.signal?.addEventListener("abort", () => rej(new AIError("cancelled", "cancelled", false)));
          });
          return { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        },
      });

      const facade = new ExecutionFacade();
      await assert.rejects(async () => {
        for await (const _c of facade.executeStream({
          scope: "writer",
          promptName: "writer",
          input: { topic: "Disconnect" },
          defaultModel: "fast",
          userId: "u-disc",
          signal: ac.signal,
          concurrencyLimiter: lim,
        })) {
          assert.strictEqual(lim.getSnapshot().globalActive, 1);
          ac.abort();
        }
      });

      assert.strictEqual(lim.getSnapshot().globalActive, 0);
    });

    await test("C8. Normal ExecutionPipeline acquires strictly 1 permit (zero double-acquisition)", async () => {
      aiConcurrencyLimiter.reset();
      let maxObservedGlobal = 0;

      providerRegistry.register({
        id: "mock-stream-conc",
        async generate() {
          maxObservedGlobal = Math.max(maxObservedGlobal, aiConcurrencyLimiter.getSnapshot().globalActive);
          return { text: "ok", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        },
        async generateJSON() { throw new Error("unused"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const ctx = new ExecutionContextContainer({
        id: "exec-conc-1",
        scope: "planner",
        promptName: "planner",
        promptVersion: "v1",
        input: {},
        messages: [{ role: "user", content: "hi" }],
        startTime: Date.now(),
        userId: "u-pipe",
      });
      ctx.responseFormat = "text";
      ctx.model = "fast";
      ctx.policy = {
        name: "P",
        scope: "planner",
        allowedModels: ["fast", "gemini-3.5-flash-lite"],
        maxAttempts: 2,
        initialDelayMs: 5,
        backoffMultiplier: 2,
        timeoutMs: 5000,
        budgetCap: 1,
        allowStreaming: false,
      };

      const pipeline = new ExecutionPipeline();
      const res = await pipeline.run(ctx);
      assert.strictEqual(res.success, true);
      assert.strictEqual(maxObservedGlobal, 1, "Must acquire strictly 1 permit, not 2");
      assert.strictEqual(aiConcurrencyLimiter.getSnapshot().globalActive, 0);
    });

    await test("C9. SSE /ai/v1/writer/stream rejects with HTTP 429 JSON BEFORE flushing SSE headers when saturated", async () => {
      aiConcurrencyLimiter.reset();
      defaultRateLimitStore.reset();
      const uid = new mongoose.Types.ObjectId();
      const token = jwt.sign({ email: "sse@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });

      const origUserFindOne = User.findOne;
      User.findOne = () => ({ select: async () => ({ _id: uid, email: "sse@openidear.test", role: 0, activate: true }) });

      // Exhaust user's ai_stream concurrency slots
      const streamMaxPerUser = aiConcurrencyLimiter.getConfig().workloads.ai_stream.maxPerUser;
      const heldPermits = [];
      for (let i = 0; i < streamMaxPerUser; i++) {
        heldPermits.push(aiConcurrencyLimiter.acquire({ userId: uid.toString(), workload: "ai_stream" }));
      }

      const aiCtrl = new AIController();
      const app = express();
      app.use(express.json());
      app.use("/", aiCtrl._router);
      const srv = http.createServer(app);
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${srv.address().port}`;

      try {
        const res = await httpRequest(
          "POST",
          `${url}/ai/v1/writer/stream`,
          { plan: { title: "Test", outline: [{ title: "Intro" }] } },
          { Authorization: `Bearer ${token}` }
        );
        assert.strictEqual(res.statusCode, 429);
        assert.strictEqual(res.json.code, "CONCURRENCY_LIMIT_EXCEEDED");
        assert(Number(res.headers["retry-after"]) >= 1);
        assert(
          String(res.headers["content-type"] || "").includes("application/json"),
          "Must return JSON 429 before sending text/event-stream headers"
        );
      } finally {
        for (const p of heldPermits) p.release();
        defaultRateLimitStore.reset();
        User.findOne = origUserFindOne;
        await new Promise((r) => srv.close(r));
      }
    });

    await test("C10. Already-aborted AbortSignal throws cancelled without acquiring any permit", () => {
      const lim = new AIConcurrencyLimiter({ maxGlobal: 2, maxPerUser: 2 });
      const ac = new AbortController();
      ac.abort();
      assert.throws(
        () => lim.acquire({ userId: "u1", workload: "ai_text", signal: ac.signal }),
        (err) => err instanceof AIError && err.code === "cancelled"
      );
      assert.strictEqual(lim.getSnapshot().globalActive, 0);
    });

    await test("C11. Prompt-loading failure in executeStream NEVER leaks a concurrency permit", async () => {
      const lim = new AIConcurrencyLimiter({ maxGlobal: 1, maxPerUser: 1 });
      const prevPromptGet = promptRegistry.get;
      promptRegistry.get = async () => {
        throw new Error("Missing prompt template");
      };
      try {
        const facade = new ExecutionFacade();
        await assert.rejects(async () => {
          for await (const _c of facade.executeStream({
            scope: "writer",
            promptName: "missing",
            input: {},
            defaultModel: "fast",
            userId: "u-prompt-err",
            concurrencyLimiter: lim,
          })) {
            // noop
          }
        }, /Missing prompt template/);
        assert.strictEqual(lim.getSnapshot().globalActive, 0);
      } finally {
        promptRegistry.get = prevPromptGet;
      }
    });

    await test("C12. Image generation orchestrator enforces ai_image_gen concurrency and releases on error", async () => {
      aiConcurrencyLimiter.reset();
      const { aiImageGenerationOrchestratorService } = require("../services/aiImageGeneration.services");
      const { aiImageGenerationService } = require("../ai/image-generation");
      const origGen = aiImageGenerationService.generate;
      let observedActive = 0;

      aiImageGenerationService.generate = async () => {
        observedActive = aiConcurrencyLimiter.getSnapshot().byWorkload.ai_image_gen || 0;
        throw new Error("Provider image failure");
      };

      try {
        await assert.rejects(
          () => aiImageGenerationOrchestratorService.generateAndSave("u-img-1", { prompt: "test" }),
          /Provider image failure/
        );
        assert.strictEqual(observedActive, 1);
        assert.strictEqual(aiConcurrencyLimiter.getSnapshot().globalActive, 0);
      } finally {
        aiImageGenerationService.generate = origGen;
        aiConcurrencyLimiter.reset();
      }
    });
  } finally {
    promptRegistry.get = origPromptGet;
    promptRegistry.getActiveVersion = origPromptVer;
    aiLogger.log = origAiLog;
    providerRegistry.unregister("mock-stream-conc");
    aiConcurrencyLimiter.reset();
  }

  console.log(`\n=== WP3.4 Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
