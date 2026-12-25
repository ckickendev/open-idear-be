require("ts-node/register");
/**
 * Gemini model catalog, request settings, editor model choice and cost rates. Offline.
 * Run: node -r ts-node/register tests/geminiModels.test.js
 */
const assert = require("assert");
const express = require("express");
const jwt = require("jsonwebtoken");
process.env.SECRET_KEY = "gemini-models-test";

const {
  SELECTABLE_CONTENT_MODELS, RETIRED_MODELS, MODEL_FALLBACK_CHAIN,
  resolveModel, validateSelectableModelId, getSelectableModelsStatus, getModelTimeoutMs,
} = require("../ai/config/models");
const { policyRegistry } = require("../ai/execution/policy");
const { GeminiProvider } = require("../ai/provider/gemini.provider");
const { calculateCost } = require("../ai/telemetry/costCalculator");
const { EditingWorkflow } = require("../ai");
const { User } = require("../models");
const EditorController = require("../controllers/editor.controller");

const messages = [{ role: "user", content: "hi" }];

function stubbedProvider(respond) {
  const provider = new GeminiProvider("test-key");
  const calls = [];
  provider.client = {
    getGenerativeModel: ({ model }) => ({
      generateContent: async (request, options) => {
        calls.push({ model, config: request.generationConfig, timeout: options.timeout });
        return respond();
      },
    }),
  };
  return { provider, calls };
}

async function main() {
  // Catalog
  const ids = SELECTABLE_CONTENT_MODELS.map((m) => m.id);
  assert.deepStrictEqual(ids.filter((id) => id.startsWith("gemini")), ["gemini-4-carbon", "gemini-helium", "gemini-3.5-flash-lite"]);
  assert.strictEqual(getSelectableModelsStatus({ GEMINI_API_KEY: "x" }).defaultModel, "gemini-helium");
  assert.strictEqual(validateSelectableModelId("gemini-2.5-pro").modelId, "gemini-helium");
  assert.strictEqual(validateSelectableModelId("gpt-x").valid, false);
  for (const [model, chain] of Object.entries(MODEL_FALLBACK_CHAIN)) {
    for (const id of [model, ...chain]) assert(!RETIRED_MODELS[id], `${id} is retired`);
  }
  for (const alias of ["fast", "quality", "writer", "vision", "default"]) assert(!RETIRED_MODELS[resolveModel(alias)]);
  for (const scope of ["planner", "writer", "editor", "publishing", "growth", "content_studio"]) {
    for (const id of ids) assert(policyRegistry.get(scope).allowedModels.includes(id), `${scope} must allow ${id}`);
  }
  console.log("✓ catalog, defaults, retired models and policy allowlist");

  // Request settings
  const ok = () => ({
    response: {
      text: () => "ok",
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 20, totalTokenCount: 35 },
    },
  });
  const { provider, calls } = stubbedProvider(ok);
  const { usage } = await provider.generate(messages, { model: "gemini-4-carbon", thinkingLevel: "medium", temperature: 0.7, maxOutputTokens: 8192 });
  await provider.generate(messages, { model: "gemini-3.5-flash-lite", maxOutputTokens: 100 });
  assert.deepStrictEqual(calls[0].config, { thinkingConfig: { thinkingLevel: "medium" }, maxOutputTokens: 8192 + 16384 });
  assert.deepStrictEqual(calls[1].config, { maxOutputTokens: 100 });
  assert.strictEqual(calls[0].timeout, calls[1].timeout * 2);
  assert.strictEqual(usage.outputTokens, 25, "thinking tokens are billed as output");
  assert(getModelTimeoutMs("gemini-4-carbon", policyRegistry.get("writer").timeoutMs) < 5 * 60 * 1000, "must fit in the job lease");
  console.log("✓ thinking level, token room, timeout and usage");

  // Carbon without billing
  const quota = stubbedProvider(() => {
    throw Object.assign(new Error("[429 ] You exceeded your current quota, please check your plan and billing details."), { status: 429 });
  });
  await assert.rejects(
    quota.provider.generate(messages, { model: "gemini-4-carbon" }),
    (err) => err.status === 402 && /Gemini Carbon has no available quota/.test(err.message)
  );
  await assert.rejects(quota.provider.generate(messages, { model: "gemini-helium" }), (err) => err.status !== 402);
  console.log("✓ clear message when Carbon has no billing");

  // Costs
  const million = { inputTokens: 1e6, outputTokens: 1e6, totalTokens: 2e6 };
  assert.strictEqual(calculateCost("gemini-4-carbon", million), 24);
  assert.strictEqual(calculateCost("gemini-3.5-flash-lite", million), 2.8);
  assert.strictEqual(calculateCost("fast", million), 2.8, "aliases are priced as the model they run");
  console.log("✓ cost rates");

  // Editor endpoint
  User.findOne = () => ({ select: async () => ({ _id: "507f1f77bcf86cd799439011", role: 0, activate: true }) });
  let options;
  const original = EditingWorkflow.prototype.execute;
  EditingWorkflow.prototype.execute = async (_input, opts) => { options = opts; return { text: "x" }; };
  const app = express();
  app.use(express.json());
  app.use("/", new EditorController()._router);
  const listener = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const post = (model) =>
    fetch(`http://127.0.0.1:${listener.address().port}/api/editor/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ email: "a@example.com" }, process.env.SECRET_KEY)}` },
      body: JSON.stringify({ action: "continue", model, context: { surroundingContext: "x" } }),
    });
  try {
    assert.strictEqual((await post("gemini-4-carbon")).status, 200);
    assert.strictEqual(options.modelOverride, "gemini-4-carbon");
    assert.strictEqual((await post(undefined)).status, 200);
    assert.strictEqual(options.modelOverride, undefined);
    assert.strictEqual((await post("not-a-model")).status, 400);
  } finally {
    EditingWorkflow.prototype.execute = original;
    listener.close();
  }
  console.log("✓ editor actions use the chosen model");
}

main().then(
  () => { console.log("Gemini model tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
