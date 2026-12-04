// =============================================================================
//  PRODUCTION READINESS REGRESSION SUITE
//  tests/productionReadiness.test.js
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
const AppServer = require("../functions/appServer");
const {
  AuthMiddleware,
  AdminMiddleware,
  OptionalAuthMiddleware,
} = require("../middlewares/auth.middleware");
const aiWorker = require("../services/aiWorker");
const aiQueueService = require("../services/aiQueue.services");
const aiAnalysisService = require("../services/aiAnalysis.services");
const { formatSafeError, sanitizeError } = require("../utils/sanitizeError");
const { TelemetryLogger, FileAILogSink } = require("../ai/telemetry/logger");
const { User, MediaAsset } = require("../models");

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

  const origReadyStateDesc =
    Object.getOwnPropertyDescriptor(mongoose.connection, "readyState") ||
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), "readyState");
  const origDb = mongoose.connection.db;
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.SECRET_KEY;
  const origHost = process.env.HOST;
  const origPort = process.env.PORT;
  const origCors = process.env.CORS_ALLOW_ORIGINS;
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

    // 5. Missing SECRET_KEY never falls back to hardcoded "SECRET_KEY" anywhere (including OptionalAuthMiddleware)
    await test("AuthMiddleware, AdminMiddleware, and OptionalAuthMiddleware reject literal 'SECRET_KEY' when env is unset", async () => {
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

      User.findOne = () => ({
        select: async () => ({ _id: "spoofed_user_id", email: "admin@test.com", role: 1, activate: true }),
      });
      const optReq = { headers: { authorization: `Bearer ${forged}` } };
      await OptionalAuthMiddleware(optReq, mockRes, () => {});
      assert.strictEqual(optReq.userInfo, undefined, "OptionalAuthMiddleware must never authenticate with fallback 'SECRET_KEY'");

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

    // 7. AIWorker.stop() aborts active signal and prevents post-stop MongoDB writes
    await test("AIWorker.stop() aborts active job signal and prevents post-shutdown DB writes", async () => {
      mockDbState(1, async () => ({ ok: 1 }));
      const origUpdate = MediaAsset.updateOne;
      const origFind = MediaAsset.findOne;
      const origAnalyze = aiAnalysisService.analyzeImage;
      const origComplete = aiQueueService.completeJob;
      const origFail = aiQueueService.failJob;

      let completeCalled = false;
      let failCalled = false;
      let signalAborted = false;

      try {
        MediaAsset.updateOne = async () => ({ acknowledged: true });
        MediaAsset.findOne = async () => ({
          _id: "asset_1",
          mimeType: "image/png",
          urls: { original: "https://example.com/test.png" },
        });
        aiAnalysisService.analyzeImage = (_url, _mime, opts) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              signalAborted = true;
              const abortErr = new Error("Aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            });
          });
        aiQueueService.completeJob = async () => { completeCalled = true; };
        aiQueueService.failJob = async () => { failCalled = true; };

        aiWorker.running = true;
        aiWorker.activeAbortController = new AbortController();
        aiWorker.activeJobPromise = aiWorker._processJob(
          { _id: "job_1", mediaAssetId: "asset_1", forceOverwrite: false },
          aiWorker.activeAbortController.signal
        );

        await new Promise((r) => setTimeout(r, 20));
        await aiWorker.stop(1000);

        assert.strictEqual(signalAborted, true, "Active job signal must be aborted on stop()");
        assert.strictEqual(completeCalled, false, "completeJob must not run after stop()");
        assert.strictEqual(failCalled, false, "failJob must not run after stop()");
      } finally {
        MediaAsset.updateOne = origUpdate;
        MediaAsset.findOne = origFind;
        aiAnalysisService.analyzeImage = origAnalyze;
        aiQueueService.completeJob = origComplete;
        aiQueueService.failJob = origFail;
        aiWorker.activeJobPromise = null;
        aiWorker.activeAbortController = null;
      }
    });

    // 8. Error & Telemetry sanitization redacts URIs, Bearer tokens, API key headers, and query params
    await test("sanitizeError and TelemetryLogger redact MongoDB URIs, Bearer tokens, API keys, and omit raw Axios configs", async () => {
      const axiosLikeErr = new Error(
        "Connect failed mongodb+srv://admin:SuperSecretPass@cluster0.mongodb.net/test and Bearer eyJhbGciOiJIUzI1NiJ9.secret and x-goog-api-key: AIzaSecret999"
      );
      axiosLikeErr.code = "ECONNABORTED";
      axiosLikeErr.response = { status: 401 };
      axiosLikeErr.config = {
        headers: {
          "x-goog-api-key": "AIzaSecret999",
          AccessKey: "BunnySecretKey888",
          Authorization: "Bearer RawHeaderToken777",
        },
      };

      const formatted = formatSafeError(axiosLikeErr, true);
      assert(!formatted.includes("SuperSecretPass"), "MongoDB password must be redacted");
      assert(!formatted.includes("AIzaSecret999"), "Gemini key must be redacted");
      assert(!formatted.includes("BunnySecretKey888"), "Raw Axios config headers must not be inspected");
      assert(!formatted.includes("RawHeaderToken777"), "Raw Authorization header must not be inspected");

      const safeObj = sanitizeError(axiosLikeErr);
      assert.strictEqual(safeObj.config, undefined);

      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openidear-log-test-"));
      const logFile = path.join(tmpDir, "ai.log");
      const sink = new FileAILogSink(logFile, 200);
      const logger = new TelemetryLogger().register(sink);

      await logger.log({
        providerId: "gemini",
        model: "gemini-2.5-flash",
        prompt: { messages: [{ role: "user", content: "hello" }] },
        durationMs: 12,
        error: new Error("Failed https://generativelanguage.googleapis.com/v1beta/x?key=SECRET_QUERY_KEY"),
      });
      await logger.log({
        providerId: "gemini",
        model: "gemini-2.5-flash",
        prompt: { messages: [{ role: "user", content: "second" }] },
        durationMs: 10,
      });

      const rotatedContent = await fs.readFile(`${logFile}.1`, "utf-8");
      assert(!rotatedContent.includes("SECRET_QUERY_KEY"), "Query API key must be redacted");
      const parsed = JSON.parse(rotatedContent.trim());
      assert.strictEqual(parsed.error.raw, undefined, "raw error must not be serialized");

      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // 9. AppServer MongoDB fatal credential/URI detection vs transient network errors
    await test("AppServer.isFatalMongoConfigError distinguishes auth/URI errors from transient network errors", () => {
      assert.strictEqual(
        AppServer.isFatalMongoConfigError({ name: "MongoParseError", message: "Invalid scheme" }),
        true
      );
      assert.strictEqual(
        AppServer.isFatalMongoConfigError({ name: "MongoServerError", code: 8000, message: "bad auth : authentication failed" }),
        true
      );
      assert.strictEqual(
        AppServer.isFatalMongoConfigError({ name: "MongoServerError", code: 18, codeName: "AuthenticationFailed", message: "Auth failed" }),
        true
      );
      assert.strictEqual(
        AppServer.isFatalMongoConfigError({ name: "MongoServerSelectionError", message: "getaddrinfo ENOTFOUND cluster0.mongodb.net" }),
        false
      );
      assert.strictEqual(
        AppServer.isFatalMongoConfigError({ name: "MongoNetworkTimeoutError", message: "connection timed out" }),
        false
      );
    });

    // 10. Production network binding defaults strictly to 127.0.0.1
    await test("AppServer binds exclusively to 127.0.0.1 in NODE_ENV=production when HOST is unset", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.HOST;
      process.env.PORT = "0";
      process.env.CORS_ALLOW_ORIGINS = "https://openidear.xyz";
      mockDbState(1, async () => ({ ok: 1 }));

      const origLoadDb = AppServer.prototype.loadDatabase;
      const testApp = Object.create(AppServer.prototype);
      testApp._app = express();
      testApp._port = 0;
      testApp._shutdownHooks = [];
      testApp.shutdown = () => {};

      const boundServer = testApp.startListening();
      await new Promise((resolve) => {
        if (boundServer.listening) return resolve();
        boundServer.once("listening", resolve);
      });

      const addr = boundServer.address();
      assert.strictEqual(addr.address, "127.0.0.1", "Production server must bind strictly to 127.0.0.1");
      await new Promise((resolve) => boundServer.close(resolve));
      AppServer.prototype.loadDatabase = origLoadDb;
    });

    // 11. package-lock.json consistency & WinSW XML configuration invariants
    await test("package-lock.json marks ts-node & typescript as prod dependencies and WinSW XML binds 127.0.0.1", async () => {
      const rootDir = path.resolve(__dirname, "..");
      const lockRaw = await fs.readFile(path.join(rootDir, "package-lock.json"), "utf-8");
      const lock = JSON.parse(lockRaw);
      const rootPkg = lock.packages[""];

      assert(rootPkg.dependencies["ts-node"], "package-lock root dependencies must include ts-node");
      assert(rootPkg.dependencies["typescript"], "package-lock root dependencies must include typescript");
      assert(!rootPkg.devDependencies?.["ts-node"], "package-lock root devDependencies must not include ts-node");
      assert.strictEqual(lock.packages["node_modules/ts-node"].dev, undefined, "ts-node must not have dev:true");
      assert.strictEqual(lock.packages["node_modules/typescript"].dev, undefined, "typescript must not have dev:true");

      const xmlRaw = await fs.readFile(path.join(rootDir, "deploy/windows/openidear-backend.xml"), "utf-8");
      assert(xmlRaw.includes('<env name="HOST" value="127.0.0.1" />'), "WinSW XML must set HOST=127.0.0.1");
      assert(xmlRaw.includes("<stoptimeout>25 sec</stoptimeout>"), "WinSW XML must set 25 sec stoptimeout");
    });

    // 12. Fail-fast startup check in NODE_ENV=production when mandatory vars missing
    await test("index.js fails fast with exit code 1 in production when mandatory env vars are missing", () => {
      const checkScript = `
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
    if (origNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = origNodeEnv;
    if (origSecret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = origSecret;
    if (origHost === undefined) delete process.env.HOST; else process.env.HOST = origHost;
    if (origPort === undefined) delete process.env.PORT; else process.env.PORT = origPort;
    if (origCors === undefined) delete process.env.CORS_ALLOW_ORIGINS; else process.env.CORS_ALLOW_ORIGINS = origCors;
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
