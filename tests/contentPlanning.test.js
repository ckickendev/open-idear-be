require("ts-node/register");
/**
 * Angle, article format, and title/opening choices reach the outline and the writer. Offline.
 * Run: node -r ts-node/register tests/contentPlanning.test.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { aiExecutionFacade } = require("../ai/execution");
const { ARTICLE_FORMATS, ContentBriefSchema, ContentOutlineSchema } = require("../ai/content-studio/schemas");
const { briefGeneratorService } = require("../ai/content-studio/brief-generator");
const { outlineGeneratorService } = require("../ai/content-studio/outline-generator");
const { normalizeWriterExecutionInput } = require("../ai/agent/writer.agent");
const { validateAndNormalizeContentBrief } = require("../utils/aiInputValidation");

const idea = {
  id: "i1", title: "Is DDR5 worth it?", hook: "Decide before you buy", contentType: "case_study", category: "Hardware",
  targetAudience: "PC gamers", difficulty: "beginner", searchIntent: "commercial", keywords: ["DDR5"],
};
const angle = { reader: "A DDR4 owner", question: "Will I notice?", opinion: "Buy the GPU first", surprise: "Latency is similar" };
const brief = { targetAudience: ["PC gamers"], tone: "Practical", length: "Short", category: "Hardware", objective: "Explain" };
const authorInput = "I paid 2,450,000đ and saw 3 fps more in Cyberpunk.";
const outline = { title: "T1", introduction: "Intro", sections: [{ id: "s1", heading: "H", purpose: "P", keyPoints: ["K"] }], conclusion: "C" };

async function main() {
  const prompt = fs.readFileSync(path.join(__dirname, "../src/ai/prompts/content-studio-outline.v1.md"), "utf8");
  const briefPrompt = fs.readFileSync(path.join(__dirname, "../src/ai/prompts/content-studio-brief.v1.md"), "utf8");
  for (const format of ARTICLE_FORMATS) {
    assert(prompt.includes(`- ${format}: `), `${format} needs a structure in the outline prompt`);
    assert(briefPrompt.includes(`- "${format}": `), `${format} needs a description in the brief prompt`);
  }
  console.log("✓ every format has a structure");

  let request;
  aiExecutionFacade.execute = async (params) => {
    request = params;
    return { success: true, data: { ...brief, format: "Poem", angle: { ...angle, opinion: "x".repeat(900), surprise: null }, inputStarters: ["My laptop: _____ (year)", "I paid $50", 7, "Before: ___"] } };
  };
  const made = await briefGeneratorService.generate({ idea });
  assert.strictEqual(request.modelOverride, "quality");
  assert.strictEqual(made.format, "Story", "an unknown format falls back to the content type's format");
  assert.strictEqual(made.angle.opinion.length, 500);
  assert.strictEqual(made.angle.surprise, "");
  assert.deepStrictEqual(made.inputStarters, ["My laptop: ___ (year)", "Before: ___"], "the AI must leave facts blank");
  assert(ContentBriefSchema.safeParse(made).success, "a generated brief must be accepted when it is sent back");
  console.log("✓ imperfect AI briefs are cleaned");

  const models = [];
  const { AIError } = require("../ai/provider/types");
  aiExecutionFacade.execute = async (params) => {
    models.push(params.modelOverride);
    return params.modelOverride === "quality"
      ? { success: false, error: new AIError("Daily quota exhausted", "quota_exceeded", false) }
      : { success: true, data: { ...brief, format: "Tutorial", angle } };
  };
  assert.strictEqual((await briefGeneratorService.generate({ idea })).format, "Tutorial");
  assert.deepStrictEqual(models, ["quality", "gemini-3.5-flash-lite"]);
  console.log("✓ planning continues on the fast model when the quality model's daily quota runs out");

  aiExecutionFacade.execute = async (params) => {
    request = params;
    return { success: true, data: { ...brief, authorInput: "I tested ten kits" } };
  };
  const withInput = await briefGeneratorService.generate({ idea, authorInput });
  assert.strictEqual(request.input.authorInput, authorInput);
  assert.strictEqual("authorInput" in withInput, false, "the AI must never write the author's input");
  console.log("✓ the brief uses the author's input and never invents it");

  const checked = validateAndNormalizeContentBrief({ ...brief, format: "Buying guide", angle, authorInput });
  assert.strictEqual(checked.brief.authorInput, authorInput);
  assert.strictEqual(validateAndNormalizeContentBrief({ ...brief, authorInput: "x".repeat(4001) }).ok, false);
  assert.deepStrictEqual([checked.brief.format, checked.brief.angle], ["Buying guide", angle]);
  assert.deepStrictEqual(validateAndNormalizeContentBrief(brief).brief, brief, "older briefs still work");
  assert.strictEqual(validateAndNormalizeContentBrief({ ...brief, format: "Poem" }).ok, false);
  assert.strictEqual(validateAndNormalizeContentBrief({ ...brief, angle: { opinion: "x".repeat(501) } }).ok, false);
  console.log("✓ request validation keeps the angle and format");

  aiExecutionFacade.execute = async (params) => {
    request = params;
    return { success: true, data: { ...outline, titleOptions: ["T1", "T2", "", 5, "T3"], openingOptions: "oops", opening: "unasked" } };
  };
  const planned = await outlineGeneratorService.generateOutline({ idea, contentBrief: checked.brief });
  assert.strictEqual(request.modelOverride, "quality");
  assert.strictEqual(request.input.format, "Buying guide");
  assert.strictEqual(request.input.authorInput, authorInput);
  for (const text of Object.values(angle)) assert(request.input.angle.includes(text));
  assert.deepStrictEqual([planned.titleOptions, planned.openingOptions, planned.opening], [["T1", "T2", "T3"], [], undefined]);
  console.log("✓ the outline is planned from the angle and format");

  const chosen = ContentOutlineSchema.parse({ ...planned, openingOptions: ["Not picked"], opening: "You have a full basket." });
  const { additionalInstructions } = normalizeWriterExecutionInput({ outline: chosen, brief: checked.brief }).promptPayload;
  for (const text of [...Object.values(angle), "Format: Buying guide", "CHOSEN OPENING", "AUTHOR'S INPUT", authorInput, "You have a full basket."]) {
    assert(additionalInstructions.includes(text), `writer must receive: ${text}`);
  }
  assert(!additionalInstructions.includes("Not picked"));
  assert(!normalizeWriterExecutionInput({ outline: planned, brief }).promptPayload.additionalInstructions.includes("CHOSEN OPENING"));
  console.log("✓ the writer gets the angle and the chosen opening");
}

main().then(
  () => { console.log("Content planning tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
