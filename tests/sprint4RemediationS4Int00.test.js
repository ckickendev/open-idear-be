/**
 * Sprint 4 Focused Remediation — Phase 1 (S4-INT-00): Backend Entrypoint & Provider Bootstrap Tests
 *
 * Verifies:
 *   1. `node --check index.js` passes with exit code 0 (zero SyntaxErrors).
 *   2. Provider bootstrap with Gemini key configured initializes `gemini` once (no duplicate registration).
 *   3. Provider bootstrap with Gemini key absent registers zero unintended fallback providers and starts AppServer even without GEMINI_API_KEY.
 *   4. Provider initialization failure is caught, redacted, leaves registry clean (zero fallback provider), and allows non-AI server startup.
 *
 * Run:
 *   node -r ts-node/register tests/sprint4RemediationS4Int00.test.js
 */

const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  ProviderRegistry,
  registerDefaultProvidersFromEnv,
  AIError,
} = require("../ai/provider");
const geminiModule = require("../ai/provider/gemini.provider");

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

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 4 REMEDIATION — PHASE 1 (S4-INT-00) ENTRYPOINT & BOOTSTRAP SUITE");
  console.log("=========================================================================");

  const indexPath = path.resolve(__dirname, "../index.js");

  await test("1. node --check index.js passes with zero syntax errors", () => {
    const check = spawnSync(process.execPath, ["--check", indexPath], {
      encoding: "utf-8",
      timeout: 10000,
    });
    assert.strictEqual(check.status, 0, `Expected exit 0, got ${check.status}: ${check.stderr}`);
    assert.strictEqual(check.stderr.trim(), "");
  });

  await test("2. Provider bootstrap with Gemini key configured initializes GeminiProvider once (idempotent, no duplicates)", () => {
    const registry = new ProviderRegistry({ autoRegisterFromEnv: false });
    const env = { GEMINI_API_KEY: "AIzaTestConfiguredKey12345" };

    let registerCalls = 0;
    const origRegister = registry.register.bind(registry);
    registry.register = (provider) => {
      registerCalls++;
      return origRegister(provider);
    };

    const first = registerDefaultProvidersFromEnv(registry, env);
    assert.strictEqual(first.missing, false);
    assert.deepStrictEqual(first.registered, ["gemini"]);
    assert.strictEqual(first.sourceKey, "GEMINI_API_KEY");
    assert.strictEqual(registerCalls, 1);
    assert.strictEqual(registry.getDefault().id, "gemini");

    // Second call must NOT re-instantiate or re-register GeminiProvider
    const second = registerDefaultProvidersFromEnv(registry, env);
    assert.strictEqual(second.missing, false);
    assert.deepStrictEqual(second.registered, ["gemini"]);
    assert.strictEqual(registerCalls, 1, "Provider must not be initialized twice");
  });

  await test("3. Provider bootstrap with Gemini key absent registers no fallback provider and index.js still boots AppServer", () => {
    const registry = new ProviderRegistry({ autoRegisterFromEnv: false });
    const res = registerDefaultProvidersFromEnv(registry, {});
    assert.strictEqual(res.missing, true);
    assert.deepStrictEqual(res.registered, []);
    assert.deepStrictEqual(registry.list(), []);
    assert.throws(
      () => registry.getDefault(),
      (err) => err instanceof AIError && err.code === "model_error"
    );

    // Subprocess check: index.js with GEMINI_API_KEY="" still reaches AppServer instantiation (not gated inside if(geminiApiKey))
    const probeScript = `
      require("dotenv").config = () => ({ parsed: {} });
      const Module = require("module");
      const origLoad = Module._load;
      let appServerStarted = false;
      Module._load = function (req, parent, isMain) {
        if (req === "./controllers/index.js") {
          const Dummy = function () { this._router = require("express").Router(); };
          return new Proxy({}, { get: () => Dummy });
        }
        if (req === "./functions/appServer") {
          return class StubAppServer {
            registerShutdownHook() {}
            startListening() { appServerStarted = true; console.log("STUB_APP_SERVER_STARTED"); }
          };
        }
        if (req === "./services") {
          return { aiWorker: { start() {}, stop() {} } };
        }
        return origLoad.apply(this, arguments);
      };
      require(${JSON.stringify(indexPath)});
      if (!appServerStarted) process.exit(2);
    `;
    const proc = spawnSync(process.execPath, ["-e", probeScript], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "development",
        MONGO_URL: "mongodb://127.0.0.1:27017/test_stub",
        SECRET_KEY: "ephemeral-test-secret-key-for-bootstrap",
        CORS_ALLOW_ORIGINS: "http://localhost:3000",
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        GOOGLE_GEMINI_API_KEY: "",
        GOOGLE_GENERATIVE_AI_API_KEY: "",
      },
      encoding: "utf-8",
      timeout: 15000,
    });
    assert.strictEqual(proc.status, 0, `Expected index.js to boot without GEMINI_API_KEY, stderr: ${proc.stderr}`);
    assert.ok(proc.stdout.includes("STUB_APP_SERVER_STARTED"));
    assert.ok(proc.stderr.includes("[AI CRITICAL] No AI providers registered at startup"));
  });

  await test("4. Provider initialization failure is handled safely with redaction and zero unintended fallback provider", () => {
    const OrigGemini = geminiModule.GeminiProvider;
    const registry = new ProviderRegistry({ autoRegisterFromEnv: false });
    try {
      geminiModule.GeminiProvider = function ThrowingProvider() {
        throw new Error("Simulated SDK init failure with key AIzaSySecretKey12345678901234567890");
      };
      assert.throws(
        () => registerDefaultProvidersFromEnv(registry, { GEMINI_API_KEY: "AIzaSySecretKey12345678901234567890" }),
        /Simulated SDK init failure/
      );
      assert.deepStrictEqual(registry.list(), [], "Registry must remain empty on failed provider initialization");
    } finally {
      geminiModule.GeminiProvider = OrigGemini;
    }

    // Subprocess check: index.js catches provider init error, redacts key, and still boots non-AI server
    const failProbeScript = `
      require("dotenv").config = () => ({ parsed: {} });
      const Module = require("module");
      const origLoad = Module._load;
      Module._load = function (req, parent, isMain) {
        if (req === "./ai") {
          return {
            providerRegistry: { list: () => [] },
            registerDefaultProvidersFromEnv: () => {
              throw new Error("Init crash Bearer secretTokenValue987654321");
            },
          };
        }
        if (req === "./controllers/index.js") {
          const Dummy = function () { this._router = require("express").Router(); };
          return new Proxy({}, { get: () => Dummy });
        }
        if (req === "./functions/appServer") {
          return class StubAppServer {
            registerShutdownHook() {}
            startListening() { console.log("STUB_BOOTED_AFTER_AI_INIT_ERR"); }
          };
        }
        if (req === "./services") {
          return { aiWorker: { start() {}, stop() {} } };
        }
        return origLoad.apply(this, arguments);
      };
      require(${JSON.stringify(indexPath)});
    `;
    const proc = spawnSync(process.execPath, ["-e", failProbeScript], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "development",
        MONGO_URL: "mongodb://127.0.0.1:27017/test_stub",
        SECRET_KEY: "ephemeral-test-secret-key-for-bootstrap",
        CORS_ALLOW_ORIGINS: "http://localhost:3000",
      },
      encoding: "utf-8",
      timeout: 15000,
    });
    assert.strictEqual(proc.status, 0, `Expected safe catch on provider init error, stderr: ${proc.stderr}`);
    assert.ok(proc.stdout.includes("STUB_BOOTED_AFTER_AI_INIT_ERR"));
    assert.ok(proc.stderr.includes("[AI CRITICAL] Provider initialization failed at startup"));
    assert.strictEqual(proc.stderr.includes("secretTokenValue987654321"), false, "Bearer token must be redacted");
  });

  console.log("=========================================================================");
  console.log(`  S4-INT-00 PHASE 1 SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
