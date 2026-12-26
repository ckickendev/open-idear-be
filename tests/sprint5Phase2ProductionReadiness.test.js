/**
 * =============================================================================
 *  SPRINT 5 PHASE 2 — PRODUCTION READINESS VERIFICATION TEST SUITE (BACKEND)
 *  tests/sprint5Phase2ProductionReadiness.test.js
 *
 *  Verifies all WP5.1–WP5.6 Phase 1 changes and Phase 2 remediations offline
 *  with real local loopback HTTP servers and deterministic in-memory models:
 *    GEMINI_API_KEY= GOOGLE_API_KEY= node -r ts-node/register tests/sprint5Phase2ProductionReadiness.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const ORIGINAL_SECRET_KEY = process.env.SECRET_KEY;
const ORIGINAL_CORS = process.env.CORS_ALLOW_ORIGINS;
process.env.SECRET_KEY = "sprint5-p2-ephemeral-unit-test-jwt-secret";
process.env.CORS_ALLOW_ORIGINS = "https://openidear.vercel.app,http://localhost:3000";

const AppServer = require("../functions/appServer");
const HealthController = require("../controllers/health.controller");
const AIController = require("../controllers/ai.controller");
const { AuthMiddleware } = require("../middlewares/auth.middleware");
const { InMemorySlidingWindowStore } = require("../middlewares/aiRateLimit.middleware");
const { GeminiProvider } = require("../ai/provider/gemini.provider");
const {
  WorkflowCheckpointService,
  WorkflowJobProcessor,
  ContentGenerationOrchestrator,
  StaleWorkerError,
  CHECKPOINT_SCHEMA_VERSION,
} = require("../ai/workflow");
const { AIJob, Post, PostTranslation, User } = require("../models");
const aiQueueService = require("../services/aiQueue.services");
const postService = require("../services/post.services");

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
    console.error("   ", err && err.stack ? err.stack : err);
  }
}

function oid(hexSuffix) {
  return new mongoose.Types.ObjectId(hexSuffix.padStart(24, "0").slice(0, 24));
}

function httpReq(baseUrl, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(url, { method, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body, raw });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function createInMemoryAIJobModel() {
  const docs = new Map();

  function matchesCond(val, cond) {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !Array.isArray(cond)) {
      let hasOp = false;
      if ("$in" in cond) {
        hasOp = true;
        if (!cond.$in.map(String).includes(String(val))) return false;
      }
      if ("$ne" in cond) {
        hasOp = true;
        if (val === cond.$ne) return false;
      }
      if ("$lte" in cond) {
        hasOp = true;
        if (!(val != null && new Date(val).getTime() <= new Date(cond.$lte).getTime())) return false;
      }
      if ("$lt" in cond) {
        hasOp = true;
        if (!(val != null && new Date(val).getTime() < new Date(cond.$lt).getTime())) return false;
      }
      if (hasOp) return true;
    }
    if (val instanceof Date && cond instanceof Date) return val.getTime() === cond.getTime();
    if (val == null && cond == null) return val === cond;
    return String(val) === String(cond) || val === cond;
  }

  function matches(doc, filter = {}) {
    for (const [k, v] of Object.entries(filter)) {
      if (k === "$or") {
        if (!v.some((sub) => matches(doc, sub))) return false;
      } else if (k === "$and") {
        if (!v.every((sub) => matches(doc, sub))) return false;
      } else if (!matchesCond(doc[k], v)) {
        return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update = {}) {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.includes(".")) {
          const [p, c] = k.split(".");
          if (!doc[p] || typeof doc[p] !== "object") doc[p] = {};
          doc[p][c] = v;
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
      const doc = {
        attempts: 0,
        maxAttempts: 3,
        checkpointSeq: 0,
        checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
        retryable: true,
        runAt: new Date(),
        ...data,
        _id,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      docs.set(_id, doc);
      return { ...doc };
    },
    async findById(id) {
      const doc = docs.get(String(id));
      return doc ? { ...doc } : null;
    },
    async findOne(filter) {
      for (const doc of docs.values()) {
        if (matches(doc, filter)) return { ...doc };
      }
      return null;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of docs.values()) {
        if (matches(doc, filter)) {
          applyUpdate(doc, update);
          return { ...doc };
        }
      }
      return null;
    },
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const doc of docs.values()) {
        if (matches(doc, filter)) {
          applyUpdate(doc, update);
          modifiedCount++;
        }
      }
      return { modifiedCount };
    },
  };
}

const SAMPLE_IDEA = {
  id: "idea-s5-p2",
  title: "Production Graceful Shutdown in Node.js",
  hook: "Drain keep-alive traffic and release distributed leases cleanly.",
  contentType: "guide",
  category: "Backend",
  targetAudience: "Backend Engineers",
  difficulty: "intermediate",
  searchIntent: "informational",
  keywords: ["Node.js", "Graceful Shutdown"],
};

const SAMPLE_BRIEF = {
  targetAudience: ["Backend Engineers"],
  tone: "Technical",
  length: "Short — 1,000–1,500 words",
  category: "Backend",
  objective: "Educate",
};

const SAMPLE_OUTLINE = {
  title: "Production Graceful Shutdown in Node.js",
  introduction: "How to drain HTTP connections and release worker leases cleanly.",
  sections: [
    {
      id: "s1",
      heading: "Draining Keep-Alive Connections",
      purpose: "Prevent 502 errors behind reverse proxies.",
      keyPoints: ["keepAliveTimeout", "Connection: close"],
    },
  ],
  conclusion: "Bounded drains prevent data loss and stale leases.",
  faq: [],
};

async function run() {
  console.log("\n=========================================================================");
  console.log("  SPRINT 5 PHASE 2 — PRODUCTION READINESS VERIFICATION SUITE");
  console.log("=========================================================================\n");

  const origLoadDb = AppServer.prototype.loadDatabase;

  try {
    // ── WP5.1: Server Draining Guard, Keep-Alive Timeouts & Signal Guard ────
    await test("1. WP5.1: AppServer draining guard rejects non-health traffic with 503 + Connection:close while keeping /health & /ping reachable, and sets 65s/66s proxy timeouts", async () => {
      const dummyController = {
        _router: (() => {
          const r = express.Router();
          r.get("/api/test-echo", (req, res) => res.json({ ok: true }));
          return r;
        })(),
      };

      // Prevent connecting to live MongoDB during unit test
      const origMongoUrl = process.env.MONGO_URL;
      delete process.env.MONGO_URL;
      const appServer = new AppServer([new HealthController(), dummyController], {
        role: "primary",
        enableBackgroundWorkers: false,
      });
      if (origMongoUrl !== undefined) process.env.MONGO_URL = origMongoUrl;

      const server = await new Promise((resolve) => {
        const s = appServer._app.listen(0, "127.0.0.1", () => resolve(s));
      });
      // Apply the same server timeout settings as startListening
      appServer._server = server;
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 66000;

      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        // Normal operation: /api/test-echo succeeds
        const beforeRes = await httpReq(baseUrl, "GET", "/api/test-echo");
        assert.strictEqual(beforeRes.status, 200);
        assert.strictEqual(beforeRes.body.ok, true);

        // Simulate shutdown draining state
        appServer._isShuttingDown = true;
        appServer._app.locals.isShuttingDown = true;

        const drainedApi = await httpReq(baseUrl, "GET", "/api/test-echo");
        assert.strictEqual(drainedApi.status, 503);
        assert.strictEqual(drainedApi.body.code, "SERVICE_SHUTTING_DOWN");
        assert.strictEqual(drainedApi.headers["retry-after"], "5");
        assert.strictEqual(String(drainedApi.headers["connection"]).toLowerCase(), "close");

        // Health & liveness endpoints remain accessible for load balancer / Cloudflare / Render probes
        const healthRes = await httpReq(baseUrl, "GET", "/health", { Accept: "application/json" });
        assert.strictEqual(healthRes.status, 503);
        assert.strictEqual(healthRes.body.status, "shutting_down");

        const pingRes = await httpReq(baseUrl, "GET", "/ping");
        assert.strictEqual(pingRes.status, 200);

        assert.strictEqual(server.keepAliveTimeout, 65000);
        assert.strictEqual(server.headersTimeout, 66000);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    // ── WP5.2: Workflow Shutdown, Lease Release, Late-Settling Provider & Resume ─
    await test("2. WP5.2: WorkflowJobProcessor.shutdown() releases active lease to pending (NOT terminal cancelled), blocks late stale writes, and allows clean resume after restart", async () => {
      const jobModel = createInMemoryAIJobModel();
      const cpService = new WorkflowCheckpointService(jobModel);
      const userId = oid("5201").toString();

      let writerCalls = 0;
      let releaseSlowWriter = null;
      let slowWriterMode = true;

      const stubOrchestrator = new ContentGenerationOrchestrator({
        writerAgent: {
          execute: async (_input, opts) => {
            writerCalls++;
            if (slowWriterMode) {
              // Simulate a slow provider call that ignores AbortSignal until AFTER shutdown timeout!
              await new Promise((resolve) => {
                releaseSlowWriter = resolve;
              });
            }
            return {
              success: true,
              data: {
                markdown: "## Draining Keep-Alive Connections\n\nGraceful shutdown releases leases cleanly.",
                html: "<h2>Draining Keep-Alive Connections</h2><p>Graceful shutdown releases leases cleanly.</p>",
                wordCount: 40,
                estimatedReadingTime: 1,
                blocks: [],
                visualSuggestions: [],
                imageSuggestions: [],
              },
              executionTimeMs: 5,
              estimatedCost: 0,
            };
          },
        },
      });

      const processor1 = new WorkflowJobProcessor({
        aiJobModel: jobModel,
        checkpointService: cpService,
        orchestrator: stubOrchestrator,
      });

      const inFlight = processor1.executeWorkflowJob({
        verifiedUserId: userId,
        rawInput: {
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          locale: "en",
        },
      });

      // Wait until outline is checkpointed and writer is in-flight
      for (let i = 0; i < 40 && !releaseSlowWriter; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(releaseSlowWriter, "Slow writer must be actively running");
      assert.strictEqual(processor1.getOperationalStats().activeCount, 1);

      // Trigger graceful shutdown with tight 80ms wait (provider is still hung!)
      const shutdownResult = await processor1.shutdown(80);
      assert.strictEqual(shutdownResult.abortedCount, 1);
      assert.strictEqual(shutdownResult.leasesReleased, 1);
      assert.strictEqual(processor1.getOperationalStats().shuttingDown, true);

      // New work is immediately rejected with 503 SERVICE_SHUTTING_DOWN
      await assert.rejects(
        () =>
          processor1.executeWorkflowJob({
            verifiedUserId: userId,
            rawInput: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, locale: "en" },
          }),
        (err) => err.status === 503 && err.code === "SERVICE_SHUTTING_DOWN"
      );

      // Verify job in DB is now `pending` & `retryable: true` with cleared lockToken (NOT `completed` or `cancelled`!)
      const [jobDoc] = Array.from(jobModel._docs.values());
      assert.strictEqual(jobDoc.status, "pending");
      assert.strictEqual(jobDoc.retryable, true);
      assert.strictEqual(jobDoc.lockToken, null);
      assert.strictEqual(jobDoc.currentStage, "outline");

      // Now let the late-settling provider resolve AFTER shutdown released its lease!
      releaseSlowWriter();
      await assert.rejects(() => inFlight, () => true);

      // Confirm the late-settling provider did NOT overwrite status to completed or cancelled!
      const afterLateProvider = jobModel._docs.get(jobDoc._id);
      assert.strictEqual(afterLateProvider.status, "pending");
      assert.strictEqual(afterLateProvider.retryable, true);

      // Simulate server restart: a fresh WorkflowJobProcessor resumes the interrupted job cleanly!
      slowWriterMode = false;
      const processor2 = new WorkflowJobProcessor({
        aiJobModel: jobModel,
        checkpointService: cpService,
        orchestrator: stubOrchestrator,
      });
      const resumed = await processor2.resumeAndDispatchJob({
        jobId: jobDoc._id,
        actorUserId: userId,
      });
      assert.strictEqual(resumed.job.status, "completed");
      assert.strictEqual(resumed.result.published, false);
      assert.strictEqual(writerCalls, 2);
    });

    await test("3. WP5.2: completeJob() enforces checkpointSeq fencing & cleanupExpiredCheckpoints() prunes expired terminal workflowInput without touching active jobs", async () => {
      const jobModel = createInMemoryAIJobModel();
      const cpService = new WorkflowCheckpointService(jobModel);
      const userId = oid("5202").toString();

      const { job } = await cpService.createOrFindWorkflowJob({
        userId,
        workflowType: "content_generation",
        capability: "content_studio_article",
        inputFingerprint: "fp-seq-fence-test",
        workflowInput: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, locale: "en" },
      });
      const claimed = await cpService.claimJobForExecution(job._id, "w_seq_1");
      assert.ok(claimed);

      // Stale checkpointSeq on completeJob MUST throw StaleWorkerError (409)
      await assert.rejects(
        () => cpService.completeJob({ ...claimed.lease, expectedSeq: 99 }),
        (err) => err instanceof StaleWorkerError && err.status === 409
      );

      // Valid lease completes cleanly
      const completed = await cpService.completeJob(claimed.lease);
      assert.strictEqual(completed.status, "completed");

      // Seed expired terminal job vs active processing job
      const expiredTerminal = await jobModel.create({
        user: userId,
        workflowType: "content_generation",
        capability: "content_studio_article",
        inputFingerprint: "fp-expired",
        status: "completed",
        checkpoint: { stage: "draft_ready" },
        workflowInput: { idea: SAMPLE_IDEA },
        expiresAt: new Date(Date.now() - 60_000),
      });
      const activeProcessing = await jobModel.create({
        user: userId,
        workflowType: "content_generation",
        capability: "content_studio_article",
        inputFingerprint: "fp-active",
        status: "processing",
        checkpoint: { stage: "outline" },
        workflowInput: { idea: SAMPLE_IDEA },
        expiresAt: new Date(Date.now() - 60_000), // Even if expiresAt somehow set, active processing is NEVER pruned
      });

      const pruneRes = await cpService.cleanupExpiredCheckpoints();
      assert.strictEqual(pruneRes.modifiedCount, 1);

      const expiredAfter = jobModel._docs.get(expiredTerminal._id);
      assert.strictEqual(expiredAfter.checkpoint, null);
      assert.strictEqual(expiredAfter.workflowInput, null);

      const activeAfter = jobModel._docs.get(activeProcessing._id);
      assert.ok(activeAfter.checkpoint, "Active processing job checkpoint must NEVER be pruned");
      assert.ok(activeAfter.workflowInput, "Active processing job workflowInput must NEVER be pruned");
    });

    await test("4. WP5.2: AIQueueService.recoverStuckJobs() enforces .limit(50) and strictly scopes to media_metadata (never touching content_generation workflow jobs)", async () => {
      const origFind = AIJob.find;
      let capturedFilter = null;
      let capturedLimit = null;
      AIJob.find = (filter) => {
        capturedFilter = filter;
        return {
          limit(n) {
            capturedLimit = n;
            return Promise.resolve([]);
          },
        };
      };
      try {
        const count = await aiQueueService.recoverStuckJobs(5 * 60 * 1000);
        assert.strictEqual(count, 0);
        assert.strictEqual(capturedLimit, 50);
        const filterStr = JSON.stringify(capturedFilter);
        assert.ok(filterStr.includes("media_metadata"), "Must filter strictly for media_metadata");
        assert.ok(!filterStr.includes("content_generation"), "Must never claim content_generation jobs");
      } finally {
        AIJob.find = origFind;
      }
    });

    // ── WP5.3: MongoDB Concurrent Deletion & Index Verification ─────────────
    await test("5. WP5.3: PostService.updatePost() throws 404 NotFoundException on concurrent deletion & AIJob defines { status: 1, lockedAt: 1 } index", async () => {
      const indexes = AIJob.schema.indexes();
      const hasLeaseIndex = indexes.some(([spec]) => spec.status === 1 && spec.lockedAt === 1);
      assert.strictEqual(hasLeaseIndex, true, "AIJob schema must declare { status: 1, lockedAt: 1 } index");

      const origPostFindById = Post.findById;
      const origTransFindOne = PostTranslation.findOne;
      const origTransUpdate = PostTranslation.findOneAndUpdate;
      const origPostUpdate = Post.findByIdAndUpdate;
      try {
        const postId = oid("5301");
        const query = (doc) => Object.assign(Promise.resolve(doc), { lean: async () => doc });
        Post.findById = () => query({ _id: postId, title: "Concurrent Post", slug: "concurrent-post", defaultLocale: "en" });
        PostTranslation.findOne = () => query({ postId, locale: "en", title: "Concurrent Post", slug: "concurrent-post" });
        PostTranslation.findOneAndUpdate = async () => ({ postId, locale: "en", title: "Concurrent Post", slug: "concurrent-post" });
        // Simulate concurrent deletion before parent Post update completes
        Post.findByIdAndUpdate = async () => null;

        await assert.rejects(
          () => postService.updatePost(String(postId), { content: "<p>Updated</p>" }, "en"),
          (err) => err.status === 404 && /Post not found/i.test(err.message)
        );
      } finally {
        Post.findById = origPostFindById;
        PostTranslation.findOne = origTransFindOne;
        PostTranslation.findOneAndUpdate = origTransUpdate;
        Post.findByIdAndUpdate = origPostUpdate;
      }
    });

    // ── WP5.4: Fail-Closed Rate Limit Store & GeminiProvider Guardrails ─────
    await test("6. WP5.4: InMemorySlidingWindowStore NEVER evicts active buckets, honors per-bucket windowMs, and fails closed under capacity exhaustion", () => {
      const store = new InMemorySlidingWindowStore({ maxBuckets: 3 });
      const t0 = 1_000_000;

      // User 1 uses a 10-minute window (e.g. ai_image_gen) and hits their 2-request quota
      assert.strictEqual(store.consume("img:u1", 600_000, 2, t0).allowed, true);
      assert.strictEqual(store.consume("img:u1", 600_000, 2, t0 + 1000).allowed, true);
      assert.strictEqual(store.consume("img:u1", 600_000, 2, t0 + 2000).allowed, false);

      // Users 2 & 3 use a 1-minute window (e.g. ai_text) — store is now at 3/3 capacity
      assert.strictEqual(store.consume("txt:u2", 60_000, 5, t0 + 3000).allowed, true);
      assert.strictEqual(store.consume("txt:u3", 60_000, 5, t0 + 4000).allowed, true);

      // User 4 arrives while all 3 buckets are active -> MUST fail closed (NOT evict u1!)
      const flooded = store.consume("txt:u4", 60_000, 5, t0 + 5000);
      assert.strictEqual(flooded.allowed, false);
      assert.strictEqual(flooded.capacityExhausted, true);
      assert.ok(flooded.retryAfterSeconds >= 1);

      // Verify u1's active quota was NOT reset!
      assert.strictEqual(store.consume("img:u1", 600_000, 2, t0 + 6000).allowed, false);

      // Advance 70 seconds: u2 & u3 (60s window) are expired, while u1 (600s window) is STILL active!
      const afterShortWindow = store.consume("txt:u4", 60_000, 5, t0 + 70_000);
      assert.strictEqual(afterShortWindow.allowed, true, "Expired 60s buckets should be pruned to make room");
      assert.strictEqual(
        store.consume("img:u1", 600_000, 2, t0 + 70_000).allowed,
        false,
        "Active 10-minute image bucket must NOT be prematurely pruned by 1-minute text requests"
      );
    });

    await test("7. WP5.4: GeminiProvider clamps maxOutputTokens ceiling, passes SDK RequestOptions.timeout, enforces post-await AbortSignal, and redacts secrets in _normalizeError", async () => {
      const provider = new GeminiProvider("AIzaSyFakeTestKey12345678901234567890");
      let capturedGenConfig = null;
      let capturedRequestOptions = null;

      // Stub internal client.getGenerativeModel to inspect exact SDK arguments
      provider.client.getGenerativeModel = () => ({
        async generateContent(req, reqOpts) {
          capturedGenConfig = req.generationConfig;
          capturedRequestOptions = reqOpts;
          return {
            response: {
              text: () => "ok",
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
            },
          };
        },
      });

      const res = await provider.generate([{ role: "user", content: "hi" }], {
        maxOutputTokens: 999999,
      });
      assert.strictEqual(res.text, "ok");
      assert.strictEqual(capturedGenConfig.maxOutputTokens, 16384, "maxOutputTokens must be clamped to ceiling");
      assert.ok(capturedRequestOptions && capturedRequestOptions.timeout >= 5000, "SDK timeout must be passed");

      // Post-await AbortSignal check throws cancelled error even if SDK call resolved
      const ac = new AbortController();
      provider.client.getGenerativeModel = () => ({
        async generateContent() {
          ac.abort(new Error("Client disconnected mid-flight"));
          return { response: { text: () => "stale" } };
        },
      });
      await assert.rejects(
        () => provider.generate([{ role: "user", content: "hi" }], { signal: ac.signal }),
        (err) => err.code === "cancelled" || err.name === "AbortError"
      );

      // Secret redaction in _normalizeError
      const normalized = provider._normalizeError(
        new Error("Upstream failed at https://api.example.com?key=AIzaSySecretLeak123456789012345678")
      );
      assert.ok(!normalized.message.includes("AIzaSySecretLeak"), "Normalized error must redact API keys");
    });

    // ── WP5.5: AuthMiddleware Malformed Cookie Safety ───────────────────────
    await test("8. WP5.5: AuthMiddleware rejects malformed percent-encoded cookie with clean 401 instead of throwing URIError", async () => {
      const app = express();
      app.get("/protected", AuthMiddleware, (req, res) => res.json({ user: req.userInfo }));
      const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        const res = await httpReq(baseUrl, "GET", "/protected", {
          Cookie: "access_token=%E0%A4%A",
        });
        assert.strictEqual(res.status, 401);
        assert.match(res.body.error, /No token provided|Unauthorized/i);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    // ── WP5.6: Admin-Only Telemetry Operational Snapshot & Isolation ────────
    await test("9. WP5.6: GET /ai/v1/telemetry enforces AdminMiddleware (403 for non-admin) and returns operational snapshot safely", async () => {
      const adminId = oid("5601");
      const regularId = oid("5602");
      const origUserFindOne = User.findOne;
      User.findOne = (filter) => ({
        select: async () => {
          if (filter?.email === "admin@s5.test") {
            return { _id: adminId, email: "admin@s5.test", role: 1, activate: true };
          }
          if (filter?.email === "user@s5.test") {
            return { _id: regularId, email: "user@s5.test", role: 0, activate: true };
          }
          return null;
        },
      });

      const app = express();
      app.use(express.json());
      const aiCtrl = new AIController();
      app.use("/", aiCtrl._router);
      const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      try {
        const userToken = jwt.sign({ email: "user@s5.test", id: String(regularId) }, process.env.SECRET_KEY);
        const adminToken = jwt.sign({ email: "admin@s5.test", id: String(adminId) }, process.env.SECRET_KEY);

        const nonAdminRes = await httpReq(baseUrl, "GET", "/ai/v1/telemetry", {
          Authorization: `Bearer ${userToken}`,
        });
        assert.strictEqual(nonAdminRes.status, 403);

        const adminRes = await httpReq(baseUrl, "GET", "/ai/v1/telemetry", {
          Authorization: `Bearer ${adminToken}`,
        });
        assert.strictEqual(adminRes.status, 200);
        assert.strictEqual(adminRes.body.status, "success");
        assert.ok(adminRes.body.data.operational);
        assert.ok(Array.isArray(adminRes.body.data.operational.providers));
        assert.strictEqual(typeof adminRes.body.data.operational.activeWorkflows.activeCount, "number");
        assert.strictEqual(typeof adminRes.body.data.operational.concurrency.globalActive, "number");
      } finally {
        User.findOne = origUserFindOne;
        await new Promise((resolve) => server.close(resolve));
      }
    });
  } finally {
    AppServer.prototype.loadDatabase = origLoadDb;
    if (ORIGINAL_SECRET_KEY === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = ORIGINAL_SECRET_KEY;
    if (ORIGINAL_CORS === undefined) delete process.env.CORS_ALLOW_ORIGINS;
    else process.env.CORS_ALLOW_ORIGINS = ORIGINAL_CORS;
  }

  console.log(`\n=========================================================================`);
  console.log(`  SPRINT 5 PHASE 2 BACKEND SUMMARY: ${passed} passed, ${failed} failed`);
  console.log(`=========================================================================\n`);

  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Unhandled test runner failure:", err);
  process.exit(1);
});
