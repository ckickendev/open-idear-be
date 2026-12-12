/**
 * =============================================================================
 *  WP3.3 PER-USER WORKLOAD AI RATE LIMITING TEST SUITE
 *  tests/wp3RateLimit.test.js
 *
 *  Run: node -r ts-node/register tests/wp3RateLimit.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const TEST_SECRET = "wp3-3-ratelimit-test-secret-2026";
process.env.SECRET_KEY = TEST_SECRET;

const {
  InMemorySlidingWindowStore,
  createAIWorkloadRateLimiter,
  defaultRateLimitStore,
  AI_WORKLOAD_LIMITS,
} = require("../middlewares/aiRateLimit.middleware");
const { proactiveRateLimiter } = require("../ai/execution/rateLimiter");
const { aiExecutionFacade } = require("../ai/execution");
const { User } = require("../models");
const AIController = require("../controllers/ai.controller");
const { contentInventoryService } = require("../ai");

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
          try {
            json = JSON.parse(data);
          } catch {
            // non-JSON
          }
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
  console.log("\n=== WP3.3 Per-User Workload Rate Limiting Tests ===\n");

  // ---------------------------------------------------------------------------
  // 1. Store & Sliding Window Behavior
  // ---------------------------------------------------------------------------
  await test("RL1. Sliding window enforces quota, returns Retry-After, and resets after window expires", () => {
    const store = new InMemorySlidingWindowStore();
    const t0 = 1_000_000;

    const r1 = store.consume("ai_text:user:u1", 60_000, 2, t0);
    assert.strictEqual(r1.allowed, true);
    assert.strictEqual(r1.remaining, 1);

    const r2 = store.consume("ai_text:user:u1", 60_000, 2, t0 + 1000);
    assert.strictEqual(r2.allowed, true);
    assert.strictEqual(r2.remaining, 0);

    const r3 = store.consume("ai_text:user:u1", 60_000, 2, t0 + 2000);
    assert.strictEqual(r3.allowed, false);
    assert.strictEqual(r3.retryAfterSeconds, 58);

    // After window expires (t0 + 60_001ms), oldest entry drops -> allowed again
    const r4 = store.consume("ai_text:user:u1", 60_000, 2, t0 + 60_001);
    assert.strictEqual(r4.allowed, true);
  });

  // ---------------------------------------------------------------------------
  // 2. Identity Isolation, Spoofing Protection & Workload Independence
  // ---------------------------------------------------------------------------
  const isolatedStore = new InMemorySlidingWindowStore();
  const textLim = createAIWorkloadRateLimiter("ai_text", { max: 2, windowMs: 60_000, store: isolatedStore });
  const studioLim = createAIWorkloadRateLimiter("ai_content_studio", { max: 2, windowMs: 60_000, store: isolatedStore });
  const publicLim = createAIWorkloadRateLimiter("ai_public_anon", { max: 2, windowMs: 60_000, store: isolatedStore });

  const app = express();
  app.use(express.json());

  // Mock auth injector for isolated middleware tests
  const injectUser = (req, _res, next) => {
    if (req.headers["x-test-user"]) {
      req.userInfo = { _id: req.headers["x-test-user"] };
    }
    next();
  };

  app.post("/text-a", injectUser, textLim, (_req, res) => res.json({ ok: true }));
  app.post("/text-b", injectUser, textLim, (_req, res) => res.json({ ok: true }));
  app.post("/studio-a", injectUser, studioLim, (_req, res) => res.json({ ok: true }));
  app.get("/public-learner", injectUser, publicLim, (_req, res) => res.json({ ok: true }));

  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    await test("RL2. Same user shares limits across route aliases; 429 contract & Retry-After are consistent", async () => {
      const r1 = await httpRequest("POST", `${baseUrl}/text-a`, {}, { "x-test-user": "userA" });
      const r2 = await httpRequest("POST", `${baseUrl}/text-b`, {}, { "x-test-user": "userA" });
      const r3 = await httpRequest("POST", `${baseUrl}/text-a`, {}, { "x-test-user": "userA" });

      assert.strictEqual(r1.statusCode, 200);
      assert.strictEqual(r2.statusCode, 200);
      assert.strictEqual(r3.statusCode, 429);
      assert.strictEqual(r3.json.status, "error");
      assert.strictEqual(r3.json.code, "RATE_LIMIT_EXCEEDED");
      assert(Number(r3.headers["retry-after"]) >= 1, "Retry-After header must be >= 1");
      assert(!r3.body.includes("userA"), "429 response must not expose user ID");
    });

    await test("RL3. Different users have independent limits (no global blocking between users)", async () => {
      // userA is already exhausted on ai_text; userB must still succeed immediately
      const t0 = Date.now();
      const rB = await httpRequest("POST", `${baseUrl}/text-a`, {}, { "x-test-user": "userB" });
      assert.strictEqual(rB.statusCode, 200);
      assert(Date.now() - t0 < 500, "Must not block waiting on another user");
    });

    await test("RL4. Spoofed userId in request body/query cannot bypass authenticated user limit", async () => {
      // userA is exhausted on ai_text; trying to spoof body.userId or query.userId must still 429
      const spoofed = await httpRequest(
        "POST",
        `${baseUrl}/text-a?userId=userC`,
        { userId: "userC" },
        { "x-test-user": "userA" }
      );
      assert.strictEqual(spoofed.statusCode, 429);
    });

    await test("RL5. Different workload categories use independent buckets", async () => {
      // userA is exhausted on ai_text, but still has full quota on ai_content_studio
      const rStudio = await httpRequest("POST", `${baseUrl}/studio-a`, {}, { "x-test-user": "userA" });
      assert.strictEqual(rStudio.statusCode, 200);
    });

    await test("RL6. Missing authenticated user context on protected workload returns 401 safely", async () => {
      const rNoAuth = await httpRequest("POST", `${baseUrl}/text-a`, {});
      assert.strictEqual(rNoAuth.statusCode, 401);
      assert.strictEqual(rNoAuth.json.code, "UNAUTHORIZED");
    });

    await test("RL7. Anonymous public route uses separate IP bucket independent from authenticated users", async () => {
      const a1 = await httpRequest("GET", `${baseUrl}/public-learner`);
      const a2 = await httpRequest("GET", `${baseUrl}/public-learner`);
      const a3 = await httpRequest("GET", `${baseUrl}/public-learner`);
      assert.strictEqual(a1.statusCode, 200);
      assert.strictEqual(a2.statusCode, 200);
      assert.strictEqual(a3.statusCode, 429);

      // Authenticated user on same public route has independent user bucket
      const u1 = await httpRequest("GET", `${baseUrl}/public-learner`, null, { "x-test-user": "userD" });
      assert.strictEqual(u1.statusCode, 200);
    });
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // ---------------------------------------------------------------------------
  // 3. Real AIController Route Aliases & Global ProactiveRateLimiter Removal
  // ---------------------------------------------------------------------------
  await test("RL8. Real AIController Content Studio aliases share one ai_content_studio bucket", async () => {
    defaultRateLimitStore.reset();
    const uid = new mongoose.Types.ObjectId();
    const token = jwt.sign({ email: "alias@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });

    const origUserFindOne = User.findOne;
    const origInspect = contentInventoryService.inspectInventory;
    User.findOne = () => ({ select: async () => ({ _id: uid, email: "alias@openidear.test", role: 0, activate: true }) });
    contentInventoryService.inspectInventory = async (topic) => ({
      topic,
      matchedArticles: [],
      allInventoryCount: 0,
      allCategories: [],
      intelligence: { summary: "ok" },
    });

    const aiCtrl = new AIController();
    const ctrlApp = express();
    ctrlApp.use(express.json());
    ctrlApp.use("/", aiCtrl._router);
    const ctrlSrv = http.createServer(ctrlApp);
    await new Promise((r) => ctrlSrv.listen(0, "127.0.0.1", r));
    const ctrlUrl = `http://127.0.0.1:${ctrlSrv.address().port}`;

    try {
      const max = AI_WORKLOAD_LIMITS.ai_content_studio.max;
      for (let i = 0; i < max; i++) {
        // Alternate between both aliases on every request
        const path =
          i % 2 === 0
            ? "/ai/v1/content-studio/intelligence"
            : "/api/ai/content-studio/intelligence";
        const res = await httpRequest("POST", `${ctrlUrl}${path}`, { topic: "GPU" }, { Authorization: `Bearer ${token}` });
        assert.strictEqual(res.statusCode, 200, `Request ${i + 1} on ${path} should succeed`);
      }

      // Next request on EITHER alias must hit 429
      const blocked = await httpRequest(
        "POST",
        `${ctrlUrl}/api/ai/content-studio/intelligence`,
        { topic: "GPU" },
        { Authorization: `Bearer ${token}` }
      );
      assert.strictEqual(blocked.statusCode, 429);
      assert.strictEqual(blocked.json.code, "RATE_LIMIT_EXCEEDED");
    } finally {
      defaultRateLimitStore.reset();
      User.findOne = origUserFindOne;
      contentInventoryService.inspectInventory = origInspect;
      await new Promise((r) => ctrlSrv.close(r));
    }
  });

  await test("RL9. ProactiveRateLimiter is non-blocking and removed from ExecutionFacade.defaultPipeline", async () => {
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) {
      await proactiveRateLimiter.throttle();
    }
    assert(Date.now() - t0 < 200, "ProactiveRateLimiter.throttle() must never block in a sleep loop");

    const pipeline = aiExecutionFacade.getPipeline();
    const middlewareNames = (pipeline.middlewares || []).map((m) => m.name);
    assert(
      !middlewareNames.includes("RateLimiter"),
      `ExecutionFacade.defaultPipeline must not include legacy RateLimiterMiddleware (got: ${middlewareNames.join(", ")})`
    );
  });

  console.log(`\n=== WP3.3 Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
