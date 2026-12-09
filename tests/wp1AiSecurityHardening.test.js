/**
 * =============================================================================
 *  WP1 AI SECURITY HARDENING TEST SUITE
 *  tests/wp1AiSecurityHardening.test.js
 *
 *  Verifies:
 *  1. Missing auth (401) on /api/editor/action and all 8 Content Studio routes
 *  2. Invalid auth (non-Bearer, tampered JWT, expired JWT -> 401; deactivated -> 403)
 *  3. Valid auth passes AuthMiddleware
 *  4. Intentionally public learner route keeps OptionalAuthMiddleware
 *  5. Ownership enforcement (403 on cross-user postId, 400 invalid, 404 missing, 200 owner)
 *  6. Payload bounds & malformed input rejection (400)
 *  7. Error redaction (no API keys, Bearer tokens, or MongoDB URIs leaked in HTTP responses)
 *
 *  Run: node tests/wp1AiSecurityHardening.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const TEST_SECRET = "wp1-test-jwt-secret-key-2026";
process.env.SECRET_KEY = TEST_SECRET;

const { User, Post } = require("../models");
const AIController = require("../controllers/ai.controller");
const EditorController = require("../controllers/editor.controller");
const CourseIntelligenceController = require("../controllers/courseIntelligence.controller");
const { contentInventoryService } = require("../ai");
const { visualAnalyticsService } = require("../services/visualAnalytics.service");
const { redactSensitiveText } = require("../utils/sanitizeError");
const AppServer = require("../functions/appServer");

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
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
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
          resolve({ statusCode: res.statusCode, body: data, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  console.log("\n=== WP1 AI Security Hardening Tests ===\n");

  const userAId = new mongoose.Types.ObjectId();
  const userBId = new mongoose.Types.ObjectId();
  const deactivatedId = new mongoose.Types.ObjectId();
  const postAId = new mongoose.Types.ObjectId();
  const missingPostId = new mongoose.Types.ObjectId();

  const tokenA = jwt.sign({ email: "usera@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenB = jwt.sign({ email: "userb@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenDeactivated = jwt.sign({ email: "locked@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenTampered = jwt.sign({ email: "usera@openidear.test" }, "wrong-secret", { algorithm: "HS256", expiresIn: "1h" });
  const tokenExpired = jwt.sign({ email: "usera@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "-10s" });

  // Mock Mongoose User.findOne & Post.findById
  const origUserFindOne = User.findOne;
  const origPostFindById = Post.findById;
  const origInspectInventory = contentInventoryService.inspectInventory;
  const origRecordEvent = visualAnalyticsService.recordEvent;

  User.findOne = ({ email }) => ({
    select: async () => {
      if (email === "usera@openidear.test") return { _id: userAId, email, role: 0, activate: true };
      if (email === "userb@openidear.test") return { _id: userBId, email, role: 0, activate: true };
      if (email === "locked@openidear.test") return { _id: deactivatedId, email, role: 0, activate: false };
      return null;
    },
  });

  Post.findById = (id) => ({
    select: async () => {
      if (String(id) === postAId.toString()) {
        return { _id: postAId, author: userAId };
      }
      return null;
    },
  });

  const aiCtrl = new AIController();
  const editorCtrl = new EditorController();
  const courseCtrl = new CourseIntelligenceController();

  const app = express();
  app.use(express.json());
  app.use("/", aiCtrl._router);
  app.use("/", editorCtrl._router);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Missing Authentication -> 401
    await test("1. Missing auth returns 401 on POST /api/editor/action", async () => {
      const res = await httpRequest("POST", `${baseUrl}/api/editor/action`, {
        action: "continue",
        context: { selectedText: "hello" },
      });
      assert.strictEqual(res.statusCode, 401);
    });

    await test("2. Missing auth returns 401 on all 8 Content Studio routes", async () => {
      const paths = [
        "/ai/v1/content-studio/ideas",
        "/api/ai/content-studio/ideas",
        "/ai/v1/content-studio/brief",
        "/api/ai/content-studio/brief",
        "/ai/v1/content-studio/outline",
        "/api/ai/content-studio/outline",
        "/ai/v1/content-studio/intelligence",
        "/api/ai/content-studio/intelligence",
      ];
      for (const p of paths) {
        const res = await httpRequest("POST", `${baseUrl}${p}`, { topic: "GPU" });
        assert.strictEqual(res.statusCode, 401, `Expected 401 for unauthenticated ${p}, got ${res.statusCode}`);
      }
    });

    // 2. Invalid Authentication -> 401 / 403
    await test("3. Non-Bearer Authorization header returns 401", async () => {
      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/intelligence`,
        { topic: "GPU" },
        { Authorization: `Basic ${tokenA}` }
      );
      assert.strictEqual(res.statusCode, 401);
    });

    await test("4. Tampered JWT signature returns 401", async () => {
      const res = await httpRequest(
        "POST",
        `${baseUrl}/api/editor/action`,
        { action: "continue" },
        { Authorization: `Bearer ${tokenTampered}` }
      );
      assert.strictEqual(res.statusCode, 401);
    });

    await test("5. Expired JWT returns 401", async () => {
      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/ideas`,
        { topic: "GPU" },
        { Authorization: `Bearer ${tokenExpired}` }
      );
      assert.strictEqual(res.statusCode, 401);
    });

    await test("6. Deactivated account (activate: false) returns 403", async () => {
      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/ideas`,
        { topic: "GPU" },
        { Authorization: `Bearer ${tokenDeactivated}` }
      );
      assert.strictEqual(res.statusCode, 403);
    });

    // 3. Valid Authentication -> 200
    await test("7. Valid Bearer JWT succeeds on POST /ai/v1/content-studio/intelligence", async () => {
      contentInventoryService.inspectInventory = async (topic) => ({
        topic,
        matchedArticles: [],
        allInventoryCount: 0,
        allCategories: [],
        intelligence: { summary: "ok" },
      });

      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/intelligence`,
        { topic: "GPU" },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.json.status, "success");
    });

    // 4. Intentionally public route preserved
    await test("8. Intentionally public learner quiz route retains OptionalAuthMiddleware", async () => {
      const layer = courseCtrl._router.stack.find(
        (l) => l.route && l.route.path === "/ai/course/lesson/:lessonId/knowledge-check/learner"
      );
      assert(layer, "Learner knowledge-check route must exist");
      const mwNames = layer.route.stack.map((s) => s.name);
      assert(
        mwNames.includes("OptionalAuthMiddleware"),
        `Expected OptionalAuthMiddleware on public learner route, got: ${mwNames.join(", ")}`
      );
    });

    // 5. Resource Ownership Enforcement
    await test("9. Non-owner User B gets 403 when passing User A's postId to AI endpoints", async () => {
      const cases = [
        {
          path: "/api/editor/action",
          body: { action: "continue", context: { postId: postAId.toString(), selectedText: "hi" } },
        },
        {
          path: "/ai/v1/enhance",
          body: { markdown: "# Hello world", options: { postId: postAId.toString() } },
        },
        {
          path: "/ai/v1/internal-link",
          body: { blocks: [{ id: "1", text: "Hello" }], currentPostId: postAId.toString() },
        },
        {
          path: "/ai/v1/visuals/batch-generate",
          body: { markdown: "# Heading\nContent", postId: postAId.toString() },
        },
        {
          path: "/ai/v1/visuals/analytics",
          body: { actionTaken: "accepted", postId: postAId.toString() },
        },
      ];

      for (const c of cases) {
        const res = await httpRequest("POST", `${baseUrl}${c.path}`, c.body, {
          Authorization: `Bearer ${tokenB}`,
        });
        assert.strictEqual(
          res.statusCode,
          403,
          `Expected 403 Forbidden for non-owner on ${c.path}, got ${res.statusCode} (${res.body})`
        );
      }
    });

    await test("10. Invalid postId format returns 400 and non-existent postId returns 404", async () => {
      const badRes = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/visuals/analytics`,
        { actionTaken: "accepted", postId: "not-an-object-id" },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(badRes.statusCode, 400);

      const missingRes = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/visuals/analytics`,
        { actionTaken: "accepted", postId: missingPostId.toString() },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(missingRes.statusCode, 404);
    });

    await test("11. Owner User A succeeds when passing own postId to POST /ai/v1/visuals/analytics", async () => {
      visualAnalyticsService.recordEvent = async (payload) => ({ _id: "rec1", ...payload });
      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/visuals/analytics`,
        { actionTaken: "accepted", postId: postAId.toString() },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.json.status, "success");
    });

    // 6. Payload Validation
    await test("12. Oversized or malformed payloads are rejected with 400", async () => {
      const longTopic = "A".repeat(600);
      const r1 = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/ideas`,
        { topic: longTopic },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(r1.statusCode, 400, "Oversized topic must return 400");

      const r2 = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/ideas`,
        { topic: "GPU", numberOfIdeas: 999 },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(r2.statusCode, 400, "Out-of-bounds numberOfIdeas must return 400");

      const r3 = await httpRequest(
        "POST",
        `${baseUrl}/api/editor/action`,
        { action: "continue", context: "not-an-object" },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(r3.statusCode, 400, "Non-object context must return 400");

      const r4 = await httpRequest(
        "DELETE",
        `${baseUrl}/ai/v1/brand-voice/invalid-id`,
        null,
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(r4.statusCode, 400, "Invalid ObjectId on deleteBrandVoice must return 400");
    });

    // 7. Error Redaction
    await test("13. Sensitive credentials are redacted from HTTP error responses", async () => {
      contentInventoryService.inspectInventory = async () => {
        throw new Error(
          "Provider failed with key AIzaSyD1234567890abcdefghijklmno and Bearer eyJhbGciOi.secret.sig at mongodb+srv://admin:superpass@cluster.mongodb.net/db"
        );
      };

      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/content-studio/intelligence`,
        { topic: "GPU" },
        { Authorization: `Bearer ${tokenA}` }
      );
      assert.strictEqual(res.statusCode, 500);
      assert(!res.body.includes("AIzaSyD1234567890"), "Gemini API key must be redacted");
      assert(!res.body.includes("eyJhbGciOi"), "Bearer token must be redacted");
      assert(!res.body.includes("superpass"), "MongoDB password must be redacted");
    });

    await test("14. AppServer global error handler redacts secrets and hides 500 details in production", async () => {
      const origNodeEnv = process.env.NODE_ENV;
      const errRouter = express.Router();
      errRouter.get("/boom", () => {
        const err = new Error("Leak: sk-proj-supersecretkey1234567890 and ?key=mysecret");
        err.status = 500;
        throw err;
      });
      errRouter.get("/client-err", () => {
        const err = new Error("Bad call with Bearer mysecrettoken123");
        err.status = 400;
        throw err;
      });

      const appSrv = new AppServer([{ _router: errRouter }]);
      const testSrv = http.createServer(appSrv._app);
      await new Promise((r) => testSrv.listen(0, "127.0.0.1", r));
      const testUrl = `http://127.0.0.1:${testSrv.address().port}`;

      try {
        process.env.NODE_ENV = "production";
        const r500 = await httpRequest("GET", `${testUrl}/boom`);
        assert.strictEqual(r500.statusCode, 500);
        assert.strictEqual(r500.json.error, "Internal Server Error");
        assert(!r500.body.includes("sk-proj-supersecretkey"));

        const r400 = await httpRequest("GET", `${testUrl}/client-err`);
        assert.strictEqual(r400.statusCode, 400);
        assert(!r400.body.includes("mysecrettoken123"));
        assert(r400.body.includes("[REDACTED]"));
      } finally {
        process.env.NODE_ENV = origNodeEnv;
        await new Promise((r) => testSrv.close(r));
      }
    });

    await test("15. redactSensitiveText redacts Gemini, OpenAI, Bearer, and MongoDB patterns", () => {
      const sample = "AIzaSyA123456789012345678901 sk-abcdef123456789012 Bearer tok123 mongodb://u:p@host/db";
      const out = redactSensitiveText(sample);
      assert(!out.includes("AIzaSyA"));
      assert(!out.includes("sk-abcdef"));
      assert(!out.includes("tok123"));
      assert(!out.includes("u:p@"));
    });
  } finally {
    User.findOne = origUserFindOne;
    Post.findById = origPostFindById;
    contentInventoryService.inspectInventory = origInspectInventory;
    visualAnalyticsService.recordEvent = origRecordEvent;
    await new Promise((r) => server.close(r));
  }

  console.log(`\n=== WP1 Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
