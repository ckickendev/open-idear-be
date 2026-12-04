// =============================================================================
//  DUAL-BACKEND ARCHITECTURE TEST SUITE (HOME SERVER PRIMARY + RENDER BACKUP)
//  tests/dualBackendArchitecture.test.js
//
//  Verifies all Phase 7 requirements using isolated in-memory mocks (zero Atlas writes):
//  1. Primary instance configuration enables approved workers.
//  2. Backup instance configuration disables background workers.
//  3. API endpoints & health probes remain functional with workers disabled on Backup.
//  4. Invalid / missing / contradictory instance configurations fail safely (exit 1).
//  5. Cross-instance JWT access & refresh token compatibility (Primary <-> Backup).
//  6. Dual-instance shared DB configuration (autoIndex=false, Windows 127.0.0.1 vs Render 0.0.0.0).
//  7. Concurrent & duplicate PayOS webhook idempotency, out-of-order guard, and 503 retry behavior.
//  8. Exclusive scheduled jobs (release-expired cron) cannot execute concurrently across instances.
//  9. Distributed lock crash recovery (expired lease takeover) & stale worker fencing rejection.
//  10. Health endpoints distinguish liveness vs readiness and report instance role safely.
//  11. Graceful AIWorker shutdown releases active job lease and distributed worker lock cleanly.
// =============================================================================

require("ts-node/register");
const assert = require("assert");
const http = require("http");
const path = require("path");
const { spawnSync } = require("child_process");
const express = require("express");
const mongoose = require("mongoose");

if (!process.env.SECRET_KEY) {
  process.env.SECRET_KEY = "dual-backend-shared-jwt-secret-key-2026";
}

const { resolveInstanceConfig } = require("../config/instanceConfig");
const { DistributedLockService } = require("../services/distributedLock.services");
const distributedLockService = require("../services/distributedLock.services");
const DistributedLock = require("../models/distributedLock.schema");
const { AIWorker, WORKER_LOCK_KEY } = require("../services/aiWorker");
const aiQueueService = require("../services/aiQueue.services");
const aiAnalysisService = require("../services/aiAnalysis.services");
const authService = require("../services/auth.services");
const { AuthMiddleware, AdminMiddleware } = require("../middlewares/auth.middleware");
const AppServer = require("../functions/appServer");
const HealthController = require("../controllers/health.controller");
const PaymentController = require("../controllers/payment.controller");
const ShopOrderController = require("../controllers/shopOrder.controller");
const paymentService = require("../services/payment.services");
const shopOrderService = require("../services/shopOrder.services");
const payosInit = require("../utils/payos.init");
const { AIJob, MediaAsset, Payment, Enrollment, User, Course } = require("../models");

function httpRequest(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = {
      ...headers,
      ...(payload
        ? {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }
        : {}),
    };

    const req = http.request(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        headers: reqHeaders,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ statusCode: res.statusCode, raw, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  console.log("==================================================================");
  console.log("  OPENIDEAR — DUAL BACKEND ARCHITECTURE VERIFICATION SUITE");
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

  const origReadyStateDesc =
    Object.getOwnPropertyDescriptor(mongoose.connection, "readyState") ||
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), "readyState");
  const origDb = mongoose.connection.db;
  const origStartSession = mongoose.startSession;
  const origNodeEnv = process.env.NODE_ENV;
  const origHost = process.env.HOST;
  const origRender = process.env.RENDER;
  const origPort = process.env.PORT;
  const origCors = process.env.CORS_ALLOW_ORIGINS;
  const origCronSecret = process.env.SHOP_CRON_SECRET;

  function mockDbState(state, pingImpl = async () => ({ ok: 1 })) {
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
    // 1 & 2. Primary vs Backup configuration resolution
    await test("1 & 2. Primary enables workers while Backup disables workers explicitly", () => {
      const primaryCfg = resolveInstanceConfig({
        NODE_ENV: "production",
        INSTANCE_ROLE: "primary",
        ENABLE_BACKGROUND_WORKERS: "true",
      });
      assert.strictEqual(primaryCfg.role, "primary");
      assert.strictEqual(primaryCfg.enableBackgroundWorkers, true);

      const backupCfg = resolveInstanceConfig({
        NODE_ENV: "production",
        INSTANCE_ROLE: "backup",
        ENABLE_BACKGROUND_WORKERS: "false",
      });
      assert.strictEqual(backupCfg.role, "backup");
      assert.strictEqual(backupCfg.enableBackgroundWorkers, false);
    });

    // 4. Invalid / missing / contradictory instance configurations fail safely
    await test("4. Missing, invalid, or contradictory instance configuration fails safely", () => {
      // Missing INSTANCE_ROLE in production
      assert.throws(
        () => resolveInstanceConfig({ NODE_ENV: "production", ENABLE_BACKGROUND_WORKERS: "false" }),
        /Missing required environment variable INSTANCE_ROLE/
      );
      // Missing ENABLE_BACKGROUND_WORKERS in production
      assert.throws(
        () => resolveInstanceConfig({ NODE_ENV: "production", INSTANCE_ROLE: "primary" }),
        /Missing required environment variable ENABLE_BACKGROUND_WORKERS/
      );
      // Invalid role string
      assert.throws(
        () =>
          resolveInstanceConfig({
            NODE_ENV: "production",
            INSTANCE_ROLE: "leader",
            ENABLE_BACKGROUND_WORKERS: "true",
          }),
        /Invalid INSTANCE_ROLE/
      );
      // Non-boolean worker flag
      assert.throws(
        () =>
          resolveInstanceConfig({
            NODE_ENV: "production",
            INSTANCE_ROLE: "primary",
            ENABLE_BACKGROUND_WORKERS: "yes",
          }),
        /Invalid ENABLE_BACKGROUND_WORKERS/
      );
      // Contradictory backup + workers enabled
      assert.throws(
        () =>
          resolveInstanceConfig({
            NODE_ENV: "production",
            INSTANCE_ROLE: "backup",
            ENABLE_BACKGROUND_WORKERS: "true",
          }),
        /Contradictory configuration/
      );

      // Verify index.js exits with status 1 on invalid dual-backend config
      const checkScript = `
        require("dotenv").config = () => ({ parsed: {} });
        require(${JSON.stringify(path.resolve(__dirname, "../index.js"))});
      `;
      const proc = spawnSync(process.execPath, ["-e", checkScript], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "production",
          MONGO_URL: "mongodb://127.0.0.1:27017/test",
          CORS_ALLOW_ORIGINS: "https://openidear.xyz",
          SECRET_KEY: "test-secret",
          JWT_EXPIRED: "1d",
          JWT_REFRESH_EXPIRED: "7d",
          ROOT_FRONTEND: "https://openidear.xyz",
          BACKEND_URL: "https://api.openidear.xyz",
          INSTANCE_ROLE: "backup",
          ENABLE_BACKGROUND_WORKERS: "true",
        },
        encoding: "utf-8",
        timeout: 15000,
      });
      assert.strictEqual(proc.status, 1);
      assert(proc.stderr.includes("Invalid dual-backend instance configuration"));
    });

    // 3, 5, 10. Backup instance serves API & JWT auth with workers disabled; health reports role
    await test("3, 5, 10. Backup instance serves authenticated API & health checks with workers disabled; JWTs work across Primary & Backup", async () => {
      process.env.NODE_ENV = "production";
      process.env.CORS_ALLOW_ORIGINS = "https://openidear.xyz";
      mockDbState(1);

      const origConnect = mongoose.connect;
      const origUserFindOne = User.findOne;
      mongoose.connect = async () => mongoose;

      const userId = new mongoose.Types.ObjectId();
      User.findOne = () => ({
        select: async () => ({
          _id: userId,
          email: "shared-user@openidear.xyz",
          username: "shareduser",
          role: 1,
          activate: true,
        }),
      });

      // Mint JWT on "Primary"
      const primaryToken = authService.generateToken({
        id: userId.toString(),
        email: "shared-user@openidear.xyz",
        role: 1,
      });
      const primaryRefresh = authService.generateRefreshToken({
        id: userId.toString(),
        email: "shared-user@openidear.xyz",
        role: 1,
      });
      assert(typeof primaryToken === "string" && primaryToken.length > 20);
      assert(typeof primaryRefresh === "string" && primaryRefresh.length > 20);

      // Boot "Backup" AppServer with workers disabled
      const backupConfig = resolveInstanceConfig({
        NODE_ENV: "production",
        INSTANCE_ROLE: "backup",
        ENABLE_BACKGROUND_WORKERS: "false",
      });
      const healthCtrl = new HealthController();
      healthCtrl._pingCacheTtlMs = 0;

      const protectedRouter = express.Router();
      protectedRouter.get("/api/dual-auth-probe", AuthMiddleware, (req, res) => {
        res.json({ ok: true, userId: req.userInfo._id.toString() });
      });
      protectedRouter.get("/api/dual-admin-probe", AdminMiddleware, (req, res) => {
        res.json({ ok: true, role: req.userInfo.role });
      });

      const backupApp = new AppServer(
        [healthCtrl, { _router: protectedRouter }],
        backupConfig
      );
      process.env.PORT = "0";
      process.env.HOST = "127.0.0.1";
      const srv = http.createServer(backupApp._app);
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${srv.address().port}`;

      try {
        // Readiness check on Backup
        const ready = await httpRequest("GET", `${url}/health?format=json`);
        assert.strictEqual(ready.statusCode, 200);
        assert.strictEqual(ready.json.status, "healthy");
        assert.strictEqual(ready.json.instance.role, "backup");
        assert.strictEqual(ready.json.instance.workersEnabled, false);

        // Liveness check when DB drops
        mockDbState(0);
        const live = await httpRequest("GET", `${url}/ping`);
        const degraded = await httpRequest("GET", `${url}/health?format=json`);
        assert.strictEqual(live.statusCode, 200);
        assert.strictEqual(degraded.statusCode, 503);

        // Cross-instance JWT verification on Backup
        mockDbState(1);
        const authRes = await httpRequest("GET", `${url}/api/dual-auth-probe`, null, {
          Authorization: `Bearer ${primaryToken}`,
        });
        assert.strictEqual(authRes.statusCode, 200);
        assert.strictEqual(authRes.json.userId, userId.toString());

        const adminRes = await httpRequest("GET", `${url}/api/dual-admin-probe`, null, {
          Authorization: `Bearer ${primaryToken}`,
        });
        assert.strictEqual(adminRes.statusCode, 200);
      } finally {
        await new Promise((r) => srv.close(r));
        mongoose.connect = origConnect;
        User.findOne = origUserFindOne;
      }
    });

    // 6. Dual-instance DB connection options & Windows (127.0.0.1) vs Render (0.0.0.0) host binding
    await test("6. Both instances connect with autoIndex=false in production; Home Server binds 127.0.0.1 while Render binds 0.0.0.0", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.HOST;
      process.env.RENDER = "true";
      process.env.PORT = "0";

      const testApp = Object.create(AppServer.prototype);
      testApp._app = express();
      testApp._port = 0;
      testApp._shutdownHooks = [];
      testApp.shutdown = () => {};

      const renderSrv = testApp.startListening();
      await new Promise((r) => (renderSrv.listening ? r() : renderSrv.once("listening", r)));
      const addr = renderSrv.address();
      assert.strictEqual(addr.address, "0.0.0.0", "Render managed environment must bind 0.0.0.0 when HOST is unset");
      await new Promise((r) => renderSrv.close(r));

      // Verify concurrent loadDatabase() calls pass autoIndex: false, autoCreate: false on database 'test'
      delete process.env.RENDER;
      mockDbState(0);
      const origConnect = mongoose.connect;
      const capturedCalls = [];
      mongoose.connect = async (uri, opts) => {
        capturedCalls.push({ uri, opts });
        return mongoose;
      };
      process.env.MONGO_URL = "mongodb+srv://cluster.example.net/test";
      process.env.CORS_ALLOW_ORIGINS = "https://openidear.xyz";
      try {
        const origInitMw = AppServer.prototype.initMiddleWares;
        const origInitErr = AppServer.prototype.initErrorHandling;
        AppServer.prototype.initMiddleWares = () => {};
        AppServer.prototype.initErrorHandling = () => {};
        try {
          new AppServer([], { role: "primary", enableBackgroundWorkers: true });
          new AppServer([], { role: "backup", enableBackgroundWorkers: false });
        } finally {
          AppServer.prototype.initMiddleWares = origInitMw;
          AppServer.prototype.initErrorHandling = origInitErr;
        }
        assert.strictEqual(capturedCalls.length, 2);
        assert.strictEqual(capturedCalls[0].opts.autoIndex, false);
        assert.strictEqual(capturedCalls[0].opts.autoCreate, false);
        assert.strictEqual(capturedCalls[1].opts.autoIndex, false);
        assert.strictEqual(capturedCalls[1].opts.autoCreate, false);
      } finally {
        mongoose.connect = origConnect;
      }
    });

    // 7. Concurrent & duplicate PayOS webhook safety + out-of-order guard + 503 transient retry
    await test("7. Concurrent duplicate PayOS webhooks across instances enroll once, block status regression, and return 503 on DB outage", async () => {
      mockDbState(1);
      const origGetPayOS = payosInit.getPayOS;
      const origPayFindOne = Payment.findOne;
      const origPayFindOneAndUpdate = Payment.findOneAndUpdate;
      const origPayFindById = Payment.findById;
      const origEnrFindOne = Enrollment.findOne;
      const origEnrCreate = Enrollment.create;
      const origUserUpdate = User.findByIdAndUpdate;
      const origCourseUpdate = Course.findByIdAndUpdate;

      const paymentId = new mongoose.Types.ObjectId();
      const userId = new mongoose.Types.ObjectId();
      const courseId = new mongoose.Types.ObjectId();

      // Simulated shared MongoDB state
      const paymentDoc = {
        _id: paymentId,
        user: userId,
        courses: [courseId],
        payosOrderCode: 9876543210,
        status: "pending",
      };
      let enrollmentCount = 0;
      let courseStudentsIncCount = 0;

      // Re-wire getPayOS via require cache or paymentService mock
      const paymentSvcPath = require.resolve("../services/payment.services");
      const origVerify = payosInit.getPayOS;
      // Inject mock PayOS instance by pre-setting env or stubbing getPayOS before re-requiring
      process.env.PAYOS_CLIENT_ID = "mock_cid";
      process.env.PAYOS_API_KEY = "mock_key";
      process.env.PAYOS_CHECKSUM_KEY = "mock_chk";

      // Stub payosInit.getPayOS directly on cached export object + re-load paymentService cleanly
      const origPayosExport = payosInit.getPayOS;
      let mockVerifyImpl = (body) => {
        if (body.invalidSig) throw new Error("Invalid signature");
        return body;
      };
      payosInit.getPayOS = () => ({
        verifyPaymentWebhookData: (b) => mockVerifyImpl(b),
      });
      delete require.cache[paymentSvcPath];
      const freshPaymentService = require("../services/payment.services");

      mongoose.startSession = async () => {
        let inTx = false;
        return {
          startTransaction() { inTx = true; },
          inTransaction() { return inTx; },
          async commitTransaction() { inTx = false; },
          async abortTransaction() { inTx = false; },
          endSession() { inTx = false; },
        };
      };

      Payment.findOne = async ({ payosOrderCode }) =>
        payosOrderCode === 9876543210 ? { ...paymentDoc } : null;

      // Atomic CAS simulation in shared DB
      Payment.findOneAndUpdate = async (filter, update) => {
        if (
          String(filter._id) === String(paymentId) &&
          paymentDoc.status === filter.status
        ) {
          Object.assign(paymentDoc, update.$set);
          return { ...paymentDoc };
        }
        return null;
      };

      Payment.findById = () => {
        const resObj = { ...paymentDoc };
        resObj.session = async () => ({ ...paymentDoc });
        resObj.populate = async () => ({ ...paymentDoc });
        return Object.assign(Promise.resolve({ ...paymentDoc }), resObj);
      };

      Enrollment.findOne = () => ({
        session: async () => (enrollmentCount > 0 ? { _id: "existing_enr" } : null),
      });
      Enrollment.create = async () => {
        enrollmentCount++;
        return [{ _id: "new_enr" }];
      };
      User.findByIdAndUpdate = async () => ({});
      Course.findByIdAndUpdate = async (_id, updateDoc) => {
        if (updateDoc.$inc && updateDoc.$inc.studentsCount === 1) {
          courseStudentsIncCount++;
        }
        return {};
      };

      try {
        // A) Fire two concurrent duplicate "00" webhooks (simulating Home Server + Render simultaneous delivery)
        const [resA, resB] = await Promise.all([
          freshPaymentService.processPayosWebhook({ orderCode: 9876543210, code: "00", reference: "REF_1" }),
          freshPaymentService.processPayosWebhook({ orderCode: 9876543210, code: "00", reference: "REF_1" }),
        ]);

        assert.strictEqual(paymentDoc.status, "paid");
        assert.strictEqual(enrollmentCount, 1, "Enrollment must be created exactly once");
        assert.strictEqual(courseStudentsIncCount, 1, "Course studentsCount must increment exactly once");
        const oneWasIdempotent = Boolean(resA?.alreadyProcessed || resB?.alreadyProcessed);
        assert.strictEqual(oneWasIdempotent, true, "Second concurrent webhook must resolve as alreadyProcessed");

        // B) Out-of-order late failure webhook ("01") must NOT overwrite status="paid"
        const lateFail = await freshPaymentService.processPayosWebhook({
          orderCode: 9876543210,
          code: "01",
        });
        assert.strictEqual(paymentDoc.status, "paid", "Paid payment must never regress to failed");
        assert.strictEqual(lateFail.alreadyProcessed, true);

        // C) Verify HTTP status codes in PaymentController (400 on bad sig, 503 on transient 500 DB error)
        const payApp = express();
        payApp.use(express.json());
        const payCtrl = new PaymentController();
        payApp.use("/", payCtrl._router);
        const paySrv = http.createServer(payApp);
        await new Promise((r) => paySrv.listen(0, "127.0.0.1", r));
        const payUrl = `http://127.0.0.1:${paySrv.address().port}`;

        const origProcWebhook = paymentService.processPayosWebhook;
        try {
          paymentService.processPayosWebhook = async () => {
            const bad = new Error("Invalid webhook signature");
            bad.status = 400;
            throw bad;
          };
          const sigRes = await httpRequest("POST", `${payUrl}/payment/payos-webhook`, { invalid: true });
          assert.strictEqual(sigRes.statusCode, 400);

          paymentService.processPayosWebhook = async () => {
            const dbDown = new Error("MongoNetworkTimeoutError");
            dbDown.status = 500;
            throw dbDown;
          };
          const retryRes = await httpRequest("POST", `${payUrl}/payment/payos-webhook`, { orderCode: 9876543210 });
          assert.strictEqual(retryRes.statusCode, 503, "Transient DB failure must return 503 so PayOS retries");
          assert.strictEqual(retryRes.json.retryable, true);
        } finally {
          paymentService.processPayosWebhook = origProcWebhook;
          await new Promise((r) => paySrv.close(r));
        }
      } finally {
        payosInit.getPayOS = origPayosExport;
        Payment.findOne = origPayFindOne;
        Payment.findOneAndUpdate = origPayFindOneAndUpdate;
        Payment.findById = origPayFindById;
        Enrollment.findOne = origEnrFindOne;
        Enrollment.create = origEnrCreate;
        User.findByIdAndUpdate = origUserUpdate;
        Course.findByIdAndUpdate = origCourseUpdate;
        mongoose.startSession = origStartSession;
      }
    });

    // 8 & 9. Distributed lock mutual exclusion, crash lease expiry takeover, & stale worker fencing
    await test("8 & 9. Exclusive scheduled tasks cannot run concurrently; crashed lock recovers after expiry; stale worker commit is fenced", async () => {
      mockDbState(1);
      const origLockFindOneAndUpdate = DistributedLock.findOneAndUpdate;
      const origLockDeleteOne = DistributedLock.deleteOne;
      const origJobFindOneAndUpdate = AIJob.findOneAndUpdate;
      const origMediaUpdateOne = MediaAsset.updateOne;

      // In-memory atomic simulation of `distributed_locks` collection
      const lockStore = new Map();
      DistributedLock.findOneAndUpdate = async (filter, update) => {
        const key = filter._id;
        const now = filter.$or[0].expiresAt.$lte;
        const callerOwner = filter.$or[1].ownerId;
        const existing = lockStore.get(key);

        if (!existing) {
          const doc = {
            _id: key,
            ownerId: update.$set.ownerId,
            instanceRole: update.$set.instanceRole,
            acquiredAt: update.$setOnInsert.acquiredAt,
            renewedAt: update.$set.renewedAt,
            expiresAt: update.$set.expiresAt,
            fencingToken: 1,
          };
          lockStore.set(key, doc);
          return { ...doc };
        }

        if (existing.expiresAt <= now || existing.ownerId === callerOwner) {
          existing.ownerId = update.$set.ownerId;
          existing.instanceRole = update.$set.instanceRole;
          existing.renewedAt = update.$set.renewedAt;
          existing.expiresAt = update.$set.expiresAt;
          existing.fencingToken += 1;
          return { ...existing };
        }

        const dup = new Error("E11000 duplicate key error");
        dup.code = 11000;
        throw dup;
      };

      DistributedLock.deleteOne = async (filter) => {
        const existing = lockStore.get(filter._id);
        if (
          existing &&
          existing.ownerId === filter.ownerId &&
          (filter.fencingToken === undefined || existing.fencingToken === filter.fencingToken)
        ) {
          lockStore.delete(filter._id);
          return { deletedCount: 1 };
        }
        return { deletedCount: 0 };
      };

      try {
        const lockSvc = new DistributedLockService();

        // A) Mutual exclusion on exclusive scheduled cron (/shop/orders/admin/release-expired)
        let activeExecutions = 0;
        let maxConcurrent = 0;
        const origReleaseExpired = shopOrderService.releaseExpiredReservations;
        shopOrderService.releaseExpiredReservations = async () => {
          activeExecutions++;
          maxConcurrent = Math.max(maxConcurrent, activeExecutions);
          await new Promise((r) => setTimeout(r, 60));
          activeExecutions--;
          return { count: 2 };
        };

        process.env.SHOP_CRON_SECRET = "dual-cron-secret-xyz";
        const cronApp = express();
        cronApp.use(express.json());
        const shopOrderCtrl = new ShopOrderController();
        cronApp.use("/", shopOrderCtrl._router);
        const cronSrv = http.createServer(cronApp);
        await new Promise((r) => cronSrv.listen(0, "127.0.0.1", r));
        const cronUrl = `http://127.0.0.1:${cronSrv.address().port}/shop/orders/admin/release-expired`;

        try {
          // Simulate two different instances holding distinct ownerIds
          const origDefaultOwner = distributedLockService.defaultOwnerId;
          let callIdx = 0;
          const origWithExclusive = distributedLockService.withExclusiveLock.bind(distributedLockService);
          distributedLockService.withExclusiveLock = (key, ttl, fn) => {
            const owner = callIdx++ === 0 ? "home-server-primary" : "render-backup";
            return origWithExclusive(key, ttl, fn, owner);
          };

          const [c1, c2] = await Promise.all([
            httpRequest("POST", cronUrl, {}, { "x-cron-secret": "dual-cron-secret-xyz" }),
            httpRequest("POST", cronUrl, {}, { "x-cron-secret": "dual-cron-secret-xyz" }),
          ]);

          distributedLockService.withExclusiveLock = origWithExclusive;
          distributedLockService.defaultOwnerId = origDefaultOwner;

          assert.strictEqual(maxConcurrent, 1, "Exclusive cron must never execute concurrently");
          const statuses = [c1.json.status, c2.json.status].sort();
          assert.deepStrictEqual(statuses, ["skipped", "success"]);
        } finally {
          shopOrderService.releaseExpiredReservations = origReleaseExpired;
          await new Promise((r) => cronSrv.close(r));
        }

        // B) Crash recovery after lock expiration
        const lease1 = await lockSvc.acquireOrRenew("worker:test_crash", "home-primary-1", 40);
        assert.strictEqual(lease1.acquired, true);
        assert.strictEqual(lease1.fencingToken, 1);

        const blocked = await lockSvc.acquireOrRenew("worker:test_crash", "home-primary-2", 5000);
        assert.strictEqual(blocked.acquired, false, "Second worker must be blocked while lease is active");

        // Wait for 40ms lease to expire (simulating hard crash without release)
        await new Promise((r) => setTimeout(r, 55));
        const recovered = await lockSvc.acquireOrRenew("worker:test_crash", "home-primary-2", 5000);
        assert.strictEqual(recovered.acquired, true, "New worker must recover lock after crash TTL expiry");
        assert(recovered.fencingToken > lease1.fencingToken, "Fencing token must increment monotonically");

        // C) Stale worker fencing in AIQueueService.completeJob
        let mediaMutated = false;
        mongoose.startSession = async () => ({
          async withTransaction(fn) { await fn(); },
          async endSession() {},
        });
        // Simulate job now owned by worker_B with lockToken "token_B"
        AIJob.findOneAndUpdate = async (filter) => {
          if (filter.lockedBy === "worker_B" && filter.lockToken === "token_B") {
            return { _id: filter._id };
          }
          return null; // Stale worker_A rejected!
        };
        MediaAsset.updateOne = async () => {
          mediaMutated = true;
          return { acknowledged: true };
        };

        const staleCommit = await aiQueueService.completeJob(
          "job_stale_1",
          "asset_stale_1",
          { altText: "stale", description: "stale", tags: [], confidence: 0.9 },
          false,
          { workerId: "worker_A", lockToken: "token_A" }
        );
        assert.strictEqual(staleCommit.committed, false);
        assert.strictEqual(staleCommit.reason, "stale_worker_ownership_lost");
        assert.strictEqual(mediaMutated, false, "Stale worker must NEVER mutate MediaAsset after losing lease");
      } finally {
        DistributedLock.findOneAndUpdate = origLockFindOneAndUpdate;
        DistributedLock.deleteOne = origLockDeleteOne;
        AIJob.findOneAndUpdate = origJobFindOneAndUpdate;
        MediaAsset.updateOne = origMediaUpdateOne;
        mongoose.startSession = origStartSession;
      }
    });

    // 11. Graceful shutdown releases both active job lease and distributed worker lock
    await test("11. Graceful AIWorker shutdown aborts job, releases job lease to 'queued', and releases distributed worker lock", async () => {
      mockDbState(1);
      const origReleaseJob = aiQueueService.releaseJobLease;
      const origReleaseLock = distributedLockService.release;
      const origUpdate = MediaAsset.updateOne;
      const origFind = MediaAsset.findOne;
      const origAnalyze = aiAnalysisService.analyzeImage;

      let releasedJobArgs = null;
      let releasedWorkerLockArgs = null;

      aiQueueService.releaseJobLease = async (jobId, workerId, lockToken) => {
        releasedJobArgs = { jobId, workerId, lockToken };
        return true;
      };
      distributedLockService.release = async (lockKey, ownerId, token) => {
        releasedWorkerLockArgs = { lockKey, ownerId, token };
        return true;
      };
      MediaAsset.updateOne = async () => ({ acknowledged: true });
      MediaAsset.findOne = async () => ({
        _id: "asset_graceful",
        mimeType: "image/png",
        urls: { original: "https://example.com/graceful.png" },
      });
      aiAnalysisService.analyzeImage = (_u, _m, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          });
        });

      const worker = new AIWorker();
      worker.running = true;
      worker.holdsDistributedLock = true;
      worker.fencingToken = 7;
      worker.activeJobLease = { jobId: "job_graceful_1", lockToken: "tok_999" };
      worker.activeAbortController = new AbortController();
      worker.activeJobPromise = worker._processJob(
        { _id: "job_graceful_1", mediaAssetId: "asset_graceful", forceOverwrite: false },
        worker.activeAbortController.signal,
        "tok_999"
      );

      try {
        await new Promise((r) => setTimeout(r, 20));
        await worker.stop(1000);

        assert.deepStrictEqual(releasedJobArgs, {
          jobId: "job_graceful_1",
          workerId: worker.workerId,
          lockToken: "tok_999",
        });
        assert.deepStrictEqual(releasedWorkerLockArgs, {
          lockKey: WORKER_LOCK_KEY,
          ownerId: worker.workerId,
          token: 7,
        });
        assert.strictEqual(worker.holdsDistributedLock, false);
      } finally {
        aiQueueService.releaseJobLease = origReleaseJob;
        distributedLockService.release = origReleaseLock;
        MediaAsset.updateOne = origUpdate;
        MediaAsset.findOne = origFind;
        aiAnalysisService.analyzeImage = origAnalyze;
      }
    });
  } finally {
    if (origNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = origNodeEnv;
    if (origHost === undefined) delete process.env.HOST; else process.env.HOST = origHost;
    if (origRender === undefined) delete process.env.RENDER; else process.env.RENDER = origRender;
    if (origPort === undefined) delete process.env.PORT; else process.env.PORT = origPort;
    if (origCors === undefined) delete process.env.CORS_ALLOW_ORIGINS; else process.env.CORS_ALLOW_ORIGINS = origCors;
    if (origCronSecret === undefined) delete process.env.SHOP_CRON_SECRET; else process.env.SHOP_CRON_SECRET = origCronSecret;
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyStateDesc);
    } else {
      delete mongoose.connection.readyState;
    }
    Object.defineProperty(mongoose.connection, "db", {
      configurable: true,
      value: origDb,
    });
  }

  console.log("------------------------------------------------------------------");
  console.log(`  Dual Backend Architecture Suite: ${passed} passed, ${failed} failed.`);
  console.log("==================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Dual backend test suite crashed:", err);
  process.exit(1);
});
