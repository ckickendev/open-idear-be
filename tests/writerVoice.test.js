require("ts-node/register");
/**
 * Writer voice rules and honest idea failures. Offline.
 * Run: node -r ts-node/register tests/writerVoice.test.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { aiExecutionFacade } = require("../ai/execution");
const { AIError } = require("../ai/provider/types");
const { promptRegistry } = require("../ai/prompt");
const { providerRegistry, FallbackStrategy } = require("../ai/provider");
const { contentInventoryService } = require("../ai/content-studio/content-inventory.service");
const { ideaGeneratorService } = require("../ai/content-studio/idea-generator");

const voiceRules = (version) => {
  const text = fs.readFileSync(path.join(__dirname, `../src/ai/prompts/writer.${version}.md`), "utf8").replace(/\r\n/g, "\n");
  const match = text.match(/ {2}2b\. HUMAN VOICE[\s\S]*?(?=\n {2}3\. )/);
  assert(match, `writer.${version}.md must contain the voice rules`);
  return match[0];
};

async function main() {
  assert.strictEqual(voiceRules("v1"), voiceRules("v2"));
  for (const part of ["OPENING", "NO ASCII ART", "NEVER INVENT EXPERIENCE", "KNOWLEDGE, NOT A DIARY", "DEPTH", "VIETNAMESE"]) assert(voiceRules("v2").includes(part));
  for (const version of ["v1", "v2"]) assert((await promptRegistry.get("writer", version)).system.includes("HUMAN VOICE"));
  for (const part of ["WHEN RULES CONFLICT", "NO INVENTED FREQUENCY", "HOW-TO STEPS", "CALLOUT LABELS"]) assert(voiceRules("v2").includes(part), part);
  assert(!/most common problem comes first/i.test(voiceRules("v2")), "the table must not ask for an invented ranking");
  for (const version of ["v1", "v2"]) assert((await promptRegistry.get("writer", version)).system.includes("complete ALL sections"));
  console.log("✓ both writing paths share the same voice rules");

  const { lengthDirective } = require("../ai/agent/writer.agent");
  const length = lengthDirective("Medium — 1,500–2,500 words", 5);
  assert(length.includes("under 1500 words") && length.includes("about 400 words"), length);
  assert.strictEqual(lengthDirective("Short", 5), "Short");
  const { ContentOutlineSchema } = require("../ai/content-studio/schemas");
  const outline = { title: "T", introduction: "I", conclusion: "C", sections: [
    { id: "1", heading: "A", purpose: "", keyPoints: [], visual: { type: "diagram", description: "Flow" } },
    { id: "2", heading: "B", purpose: "", keyPoints: [], visual: { type: "gif" } },
  ] };
  const parsed = ContentOutlineSchema.parse(outline);
  assert.strictEqual(parsed.sections[0].visual.type, "diagram");
  assert.strictEqual(parsed.sections[1].visual, undefined, "an unusable visual must not fail the outline");
  console.log("✓ the writer gets a length per section, and the outline can plan pictures");

  contentInventoryService.inspectInventory = async () => ({ matchedArticles: [], allCategories: [], intelligence: { summary: "" } });
  const malformed = new AIError("Model returned invalid JSON.", "parse_error", false);
  let retries = 0;
  let retry;
  providerRegistry.getDefault = () => ({ id: "gemini", generateJSON: async () => { retries++; return retry(); } });
  const generate = () => ideaGeneratorService.generate({ topic: "DDR5", contentGoal: "seo", numberOfIdeas: 3, language: "en" });
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  aiExecutionFacade.execute = async () => ({ success: false, data: undefined, error: malformed });
  retry = () => ({ data: { ideas: [{ id: "a", title: "Is DDR5 worth it?" }] }, usage });
  assert.strictEqual((await generate()).ideas[0].title, "Is DDR5 worth it?");
  assert.strictEqual(retries, 1);
  console.log("✓ a malformed reply is retried");

  retry = () => { throw malformed; };
  await assert.rejects(generate(), (err) => err.status === 502 && /try again/.test(err.message));
  retry = () => ({ data: { ideas: [{ hook: "no title" }] }, usage });
  await assert.rejects(generate(), (err) => err.status === 502);
  console.log("✓ two failures give a clear error, never template ideas");

  retries = 0;
  aiExecutionFacade.execute = async () => ({ success: false, error: new AIError("bad key", "auth_error", false) });
  await assert.rejects(generate(), (err) => err.code === "auth_error");
  assert.strictEqual(retries, 0);
  console.log("✓ errors a retry cannot fix are reported at once");

  providerRegistry.list = () => ["gemini", "anthropic"];
  providerRegistry.get = (id) => ({ id });
  await assert.rejects(
    new FallbackStrategy().executeWithFallback(async ({ id }) => {
      throw id === "gemini" ? new AIError("busy", "provider_error", true, 503) : new AIError("invalid x-api-key", "auth_error", false, 401);
    }, "gemini"),
    /busy/
  );
  console.log("✓ a rejected backup key does not hide the original error");
}

main().then(
  () => { console.log("Writer voice tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
