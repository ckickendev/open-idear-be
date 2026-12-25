require("ts-node/register");
/**
 * A used-up daily quota or a rejected Claude key must not stop an article. Offline.
 * Run: node -r ts-node/register tests/writerQuota.test.js
 */
const assert = require("assert");
require("mongoose").set("bufferCommands", false);
const { providerRegistry } = require("../ai/provider");
const { AIError } = require("../ai/provider/types");
const { WriterAgent } = require("../ai/agent/writer.agent");
const { executePlanning } = require("../ai/content-studio/planning-execution");

const HELIUM = "gemini-helium";
const LITE = "gemini-3.5-flash-lite";
const CLAUDE = "claude-sonnet-4-5-20250929";
const outline = { title: "T", introduction: "I", conclusion: "C", sections: [{ id: "s", heading: "H", purpose: "P", keyPoints: ["K"] }] };
const badKey = () => new AIError("bad key", "auth_error", false, undefined, undefined, 401);
const quota = () => new AIError("limit", "quota_exceeded", false, undefined, undefined, 429);
let models = [];
let failWith = {};
const attempt = (model) => { models.push(model); if (failWith[model]) throw failWith[model](); };

async function stream(modelOverride) {
  models = [];
  const fallbacks = [];
  let text = "";
  for await (const chunk of new WriterAgent().executeStream({ outline }, { promptVersionOverride: "v2", modelOverride, onModelFallback: (m) => fallbacks.push(m) })) text += chunk;
  return { text, fallbacks };
}

async function main() {
  for (const id of providerRegistry.list()) providerRegistry.unregister(id);
  providerRegistry.register({
    id: "mock",
    async generate(_messages, { model }) { attempt(model); return { text: "Edited", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; },
    async generateJSON(_messages, { model }) {
      attempt(model);
      return { data: { markdown: "## H\n\nText", wordCount: 2, estimatedReadingTime: 1, visualSuggestions: [] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
    async *stream(_messages, { model }) { attempt(model); yield "## H\n\nText"; return { inputTokens: 1, outputTokens: 1, totalTokens: 2 }; },
  });

  failWith = { [HELIUM]: quota };
  assert.deepStrictEqual(await stream(HELIUM), { text: "## H\n\nText", fallbacks: [LITE] });
  assert.deepStrictEqual(models, [HELIUM, LITE]);
  models = [];
  const result = await new WriterAgent().execute({ outline }, { modelOverride: HELIUM });
  assert(result.data.markdown.includes("Text"));
  assert.strictEqual(models.at(-1), LITE);
  console.log("✓ both writing paths switch to the fast model");

  failWith = { [HELIUM]: quota, [LITE]: quota };
  await assert.rejects(stream(HELIUM), (err) => err.code === "quota_exceeded");
  assert.strictEqual(models.length, 2);
  await assert.rejects(stream(LITE), (err) => err.code === "quota_exceeded");
  assert.deepStrictEqual(models, [LITE]);
  failWith = { [HELIUM]: badKey };
  await assert.rejects(stream(HELIUM), (err) => err.code === "auth_error");
  assert.deepStrictEqual(models, [HELIUM]);
  console.log("✓ it stops when no other model can help");

  failWith = { [CLAUDE]: badKey };
  assert.deepStrictEqual(await stream(CLAUDE), { text: "## H\n\nText", fallbacks: [HELIUM] });
  assert.deepStrictEqual(models, [CLAUDE, HELIUM]);
  models = [];
  await new WriterAgent().execute({ outline }, { modelOverride: CLAUDE });
  assert.strictEqual(models.at(-1), HELIUM);
  failWith = { [CLAUDE]: badKey, [HELIUM]: quota };
  assert.deepStrictEqual((await stream(CLAUDE)).fallbacks, [HELIUM, LITE]);
  assert.deepStrictEqual(models, [CLAUDE, HELIUM, LITE]);
  models = [];
  const planned = await executePlanning({ scope: "writer", promptName: "content-studio-editor", responseFormat: "text", input: { article: "## H", title: "T", language: "English", authorInput: "(none given)", fixedOpening: "(none)" } }, CLAUDE);
  assert(planned.data);
  assert.strictEqual(models.at(-1), LITE);
  console.log("✓ a rejected Claude key hands over to Gemini, in writing and editing");
}

main().then(
  () => { console.log("Writer quota tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
