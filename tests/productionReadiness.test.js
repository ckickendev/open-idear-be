// =============================================================================
//  PRODUCTION READINESS REGRESSION SUITE
//  tests/productionReadiness.test.js
//
//  Verifies:
//  1. Liveness (/ping, /health/live) stays 200 when MongoDB is disconnected.
//  2. Readiness (/health, /api/health, /health/ready) returns 503 on DB disconnect,
//     503 on DB ping failure, 503 during graceful shutdown drain, and 200 when ready.
//  3. Production mode redacts OS/PID/memory/DB-name metadata and renders HTML safely.
//  4. AuthMiddleware & AdminMiddleware reject tokens if SECRET_KEY is unset (no hardcoded fallback).
//  5. AIWorker.stop() awaits in-flight job completion before resolving.
//  6. TelemetryLogger strips raw error objects and redacts ?key= secrets.
//  7. GET /ai/v1/telemetry enforces AdminMiddleware (403 for standard non-admin user).
//  8. index.js fails fast with exit code 1 in NODE_ENV=production when mandatory env vars are missing.
// =============================================================================

require("ts-node/register");
const assert = require("assert");
const http = require("http");
const os = require("os");
const path = require("path");
const fs = require("fs/promises");
const { spawnSync } = require("child_process");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

if (!process.env.SECRET_KEY) {
  process.env.SECRET_KEY = "prod-readiness-unit-test-secret";
}

const HealthController = require("../controllers/health.controller");
const AIController = require("../controllers/ai.controller");
const { AuthMiddleware, AdminMiddleware } = require("../middlewares/auth.middleware");
const aiWorker = require("../services/aiWorker");
const { TelemetryLogger, FileAILogSink } = require("../ai/telemetry/logger");
const { User } = require("../models");

async function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ statusCode: res.statusCode, raw, json, headers: res.headers });
      });
    });
    req.on("error", reject);
  });
}

async function run() {
  console.log("==================================================================");
  console.log("  OPENIDEAR — PRODUCTION READINESS VERIFICATION SUITE");
  console.log("==================================================================\n");

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(`    ${err.stack || err.message}`);
      failed++;
    }
  }

  // Ephemeral Express app for health & AI route verification
  const app = express();
  app.locals.isShuttingDown = false;
  const healthCtrl = new HealthController();
  healthCtrl._pingCacheTtlMs = 0; // disable cache for deterministic state transitions in test
  const aiCtrl = new AIController();
  app.use("/", healthCtrl._router);
  app.use("/", aiCtrl._router);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState") ||
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), "readyState");
  const origDb = mongoose.connection.db;
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.SECRET_KEY;
  const origFindOne = User.findOne;

  function mockDbState(state, pingImpl) {
    Object.defineProperty(mongoose.connection, "readyState", {
      configurable: true,
      get: () => state,
    });
    Object.defineProperty(mongoose.connection, "db", {
      configurable: true,
      value: state === 1 ? { admin: () => ({ ping: pingImpl }) } : null,
    });
  }

  try {
    // 1. Liveness vs Readiness when DB is disconnected
    await test("Liveness (/ping, /health/live) returns 200 while Readiness (/health) returns 503 when DB is disconnected", async () => {
      mockDbState(0, async () => ({ ok: 1 }));
      const live1 = await httpGet(`${base}/ping`);
      const live2 = await httpGet(`${base}/health/live`);
      const ready = await httpGet(`${base}/health?format=json`);

      assert.strictEqual(live1.statusCode, 200);
      assert.strictEqual(live1.json.status, "alive");
      assert.strictEqual(live2.statusCode, 200);
      assert.strictEqual(ready.statusCode, 503);
      assert.strictEqual(ready.json.status, "degraded");
    });

    // 2. Readiness fails when readyState === 1 but admin().ping() throws
    await test("Readiness (/health, /api/health, /health/ready) returns 503 if DB ping fails despite readyState=1", async () => {
      mockDbState(1, async () => { throw new Error("Socket hung"); });
      const r1 = await httpGet(`${base}/health?format=json`);
      const r2 = await httpGet(`${base}/api/health?format=json`);
      const r3 = await httpGet(`${base}/health/ready?format=json`);

      assert.strictEqual(r1.statusCode, 503);
      assert.strictEqual(r2.statusCode, 503);
      assert.strictEqual(r3.statusCode, 503);
      assert.strictEqual(r1.json.database.connected, false);
    });

    // 3. Readiness succeeds & redacts internal metadata in NODE_ENV=production
    await test("Production Readiness returns 200, redacts OS/PID/DB name, and renders HTML safely", async () => {
      process.env.NODE_ENV = "production";
      mockDbState(1, async () => ({ ok: 1 }));

      const jsonRes = await httpGet(`${base}/health?format=json`);
      assert.strictEqual(jsonRes.statusCode, 200);
      assert.strictEqual(jsonRes.json.status, "healthy");
      assert.strictEqual(jsonRes.json.environment, "production");
      assert.strictEqual(jsonRes.json.system, undefined, "system block must be redacted in production");
      assert.strictEqual(jsonRes.json.database.name, undefined, "database.name must be redacted in production");

      const htmlRes = await httpGet(`${base}/health`, { Accept: "text/html" });
      assert.strictEqual(htmlRes.statusCode, 200);
      assert(htmlRes.raw.includes("OpenIdear Backend"), "HTML dashboard must render without crashing");
      assert(!htmlRes.raw.includes("Render Cloud"), "Stale Render Cloud label must be removed");
    });

    // 4. Readiness reports 503 shutting_down during graceful drain
    await test("Readiness transitions immediately to 503 shutting_down during graceful drain", async () => {
      app.locals.isShuttingDown = true;
      mockDbState(1, async () => ({ ok: 1 }));

      const res = await httpGet(`${base}/health?format=json`);
      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(res.json.status, "shutting_down");
      app.locals.isShuttingDown = false;
    });

    // 5. Missing SECRET_KEY never falls back to hardcoded "SECRET_KEY"
    await test("AuthMiddleware & AdminMiddleware reject tokens forged with literal 'SECRET_KEY' when env is unset", async () => {
      delete process.env.SECRET_KEY;
      const forged = jwt.sign({ email: "admin@test.com" }, "SECRET_KEY");
      const req = { headers: { authorization: `Bearer ${forged}` } };
      let nextCalled = false;
      let statusSent = 200;
      const mockRes = {
        status(c) { statusSent = c; return this; },
        send() { return this; },
        json() { return this; },
      };

      await AuthMiddleware(req, mockRes, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, false, "AuthMiddleware must reject when SECRET_KEY is unset");
      assert.strictEqual(statusSent, 403);

      statusSent = 200;
      await AdminMiddleware(req, mockRes, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, false, "AdminMiddleware must reject when SECRET_KEY is unset");
      assert(statusSent >= 400);

      process.env.SECRET_KEY = origSecret;
    });

    // 6. GET /ai/v1/telemetry requires AdminMiddleware
    await test("GET /ai/v1/telemetry blocks non-admin users with HTTP 403", async () => {
      process.env.SECRET_KEY = origSecret;
      const userToken = jwt.sign({ email: "member@test.com" }, origSecret);
      User.findOne = () => ({
        select: async () => ({
          _id: new mongoose.Types.ObjectId(),
          email: "member@test.com",
          role: 0,
          activate: true,
        }),
      });

      const res = await httpGet(`${base}/ai/v1/telemetry`, {
        Authorization: `Bearer ${userToken}`,
      });
      assert.strictEqual(res.statusCode, 403);
    });

    // 7. AIWorker.stop() awaits in-flight job completion
    await test("AIWorker.stop() waits for activeJobPromise before resolving", async () => {
      let finished = false;
      aiWorker.running = true;
      aiWorker.activeJobPromise = new Promise((resolve) => {
        setTimeout(() => {
          finished = true;
          resolve();
        }, 80);
      });

      await aiWorker.stop(1000);
      assert.strictEqual(finished, true, "stop() must await in-flight job completion");
      assert.strictEqual(aiWorker.running, false);
      aiWorker.activeJobPromise = null;
    });

    // 8. TelemetryLogger strips raw error and redacts ?key= secrets + rotates
    await test("TelemetryLogger redacts ?key= secrets, omits raw error, and rotates ai.log", async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openidear-log-test-"));
      const logFile = path.join(tmpDir, "ai.log");
      const sink = new FileAILogSink(logFile, 200); // tiny 200B threshold to test rotation
      const logger = new TelemetryLogger().register(sink);

      const leakedErr = new Error("Request failed https://generativelanguage.googleapis.com/v1beta/models/x?key=SUPER_SECRET_123&alt=json");
      leakedErr.config = { headers: { Authorization: "Bearer SECRET" } };

      await logger.log({
        providerId: "gemini",
        model: "gemini-2.5-flash",
        prompt: { messages: [{ role: "user", content: "hello" }] },
        durationMs: 12,
        error: leakedErr,
      });

      // Trigger rotation with second entry
      await logger.log({
        providerId: "gemini",
        model: "gemini-2.5-flash",
        prompt: { messages: [{ role: "user", content: "second" }] },
        durationMs: 10,
      });

      const rotatedContent = await fs.readFile(`${logFile}.1`, "utf-8");
      assert(!rotatedContent.includes("SUPER_SECRET_123"), "API key query param must be redacted");
      assert(rotatedContent.includes("[REDACTED]"), "Redaction marker must appear");
      const parsed = JSON.parse(rotatedContent.trim());
      assert.strictEqual(parsed.error.raw, undefined, "raw error object must not be serialized");

      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // 9. Fail-fast startup check in NODE_ENV=production when mandatory vars missing
    await test("index.js fails fast with exit code 1 in production when mandatory env vars are missing", () => {
      const checkScript = `
        const fs = require("fs");
        // Prevent dotenv from reading local .env by pointing to an empty temp dir or pre-setting NODE_ENV=production with empty vars
        require("dotenv").config = () => ({ parsed: {} });
        require(${JSON.stringify(path.resolve(__dirname, "../index.js"))});
      `;
      const result = spawnSync(process.execPath, ["-e", checkScript], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "production",
          MONGO_URL: "",
          SECRET_KEY: "",
          CORS_ALLOW_ORIGINS: "",
        },
        encoding: "utf-8",
        timeout: 15000,
      });

      assert.strictEqual(result.status, 1, `Expected exit code 1, got ${result.status}`);
      assert(
        result.stderr.includes("[CRITICAL] Missing required environment variables"),
        "Expected critical missing env error on stderr"
      );
    });
  } finally {
    process.env.NODE_ENV = origNodeEnv;
    process.env.SECRET_KEY = origSecret;
    User.findOne = origFindOne;
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyStateDesc);
    } else {
      delete mongoose.connection.readyState;
    }
    Object.defineProperty(mongoose.connection, "db", {
      configurable: true,
      value: origDb,
    });
    await new Promise((resolve) => server.close(resolve));
  }

  console.log("------------------------------------------------------------------");
  console.log(`  Production Readiness Suite: ${passed} passed, ${failed} failed.`);
  console.log("==================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Suite crashed:", err);
  process.exit(1);
});
