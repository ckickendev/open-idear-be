require("ts-node/register");
/**
 * The editor pass improves a draft and can never damage it. Offline.
 * Run: node -r ts-node/register tests/articleEditor.test.js
 */
const assert = require("assert");
const { aiExecutionFacade } = require("../ai/execution");
const { AIError } = require("../ai/provider/types");
const { editArticle, protectBlocks } = require("../ai/content-studio/article-editor");
const { WorkflowDispatchInputSchema } = require("../ai/workflow/workflowJobProcessor");
const { withMarkdown } = require("../ai/agent/writer.agent");

const code = "```js\n# not a heading\nrun();\n\nrun();\n```";
const image = "![Chart](https://cdn.test/a.png)";
const draft = [
  "You have a full basket. Let us look at this topic in detail.",
  `## Speed\n\nSpeed is important. It reaches 7000 MB/s. See [the docs](https://docs.test/x).\n\n${code}`,
  `## Price\n\nIt costs 2,450,000đ. Furthermore, price is important.\n\n${image}\n\n| A | B |\n|---|---|\n| 1 | 2 |`,
].join("\n\n");

let requests = [];
const reply = (makeText) => {
  requests = [];
  aiExecutionFacade.execute = async (params) => {
    requests.push(params);
    const text = makeText(params.input.article, requests.length);
    return { success: true, data: text };
  };
};
const edit = (extra = {}) => editArticle({ markdown: draft, title: "T", language: "en", ...extra });

async function main() {
  const { text, restore } = protectBlocks(draft);
  assert(!text.includes("run()") && !text.includes("a.png") && text.includes("[[KEEP_1]]"));
  assert.strictEqual(restore(text), draft);
  console.log("✓ code and images are taken out and put back unchanged");

  reply((article) => article.replace(" Let us look at this topic in detail.", "").replace("Furthermore, price is important.", "Wait for a sale."));
  let result = await edit({ authorInput: "I paid 2,450,000đ", fixedOpening: "You have a full basket.", model: "gemini-helium" });
  assert.deepStrictEqual([result.applied, result.sectionsEdited], [true, 2]);
  assert(result.wordsAfter < result.wordsBefore);
  for (const kept of [code, image, "7000 MB/s", "https://docs.test/x", "Wait for a sale."]) assert(result.markdown.includes(kept), kept);
  assert(!result.markdown.includes("KEEP_") && !result.markdown.includes("Let us look"));
  assert.deepStrictEqual([requests[0].modelOverride, requests[0].input.authorInput], ["gemini-helium", "I paid 2,450,000đ"]);
  console.log("✓ a good edit is used and gets the author's notes");

  const badEdits = {
    new_number: (a) => a.replace("It reaches 7000 MB/s.", "It reaches 7000 MB/s, 45% faster."),
    lost_code: (a) => a.replace("[[KEEP_1]]", ""),
    link: (a) => a.replace("https://docs.test/x", "https://fake.test"),
    first_person: (a) => a.replace("Speed is important.", "I tested the speed."),
    too_long: (a) => a.replace("Speed is important.", "Many new words here. ".repeat(40)),
    empty: (a) => a.replace(/## Speed[\s\S]*?(?=## Price)/, "## Speed\n\n"),
  };
  for (const [name, change] of Object.entries(badEdits)) {
    reply((article) => change(article).replace("Furthermore, price is important.", "Wait for a sale."));
    result = await edit();
    assert.strictEqual(result.applied, true, name);
    assert(result.markdown.includes("Wait for a sale."), `${name}: the good section is used`);
    assert(result.markdown.includes(draft.split("\n\n## Price")[0]), `${name}: the bad section keeps its draft`);
  }
  reply((article) => article.replace("| 1 | 2 |", ""));
  assert.strictEqual((await edit()).applied, false);
  reply((article) => article.replace("You have a full basket.", "Your basket is full."));
  assert.strictEqual((await edit({ fixedOpening: "You have a full basket." })).applied, false);
  console.log("✓ a section with an invented, lost or changed fact keeps its draft text");

  const guide = [
    "Bạn sắp lắp RAM.",
    "## Cần chuẩn bị gì\n\n> **Thông tin nhanh:**\n> - Thời gian: 15-30 phút\n\n- [ ] **Tua vít:** mở nắp máy\n- [ ] **RAM mới:** đúng loại",
    "## Bước 1: Tháo nắp máy\n\n> **Cảnh báo:** Rút điện trước khi mở máy.\n\nMở nắp máy thật nhẹ tay.\n\n> **Mẹo:** Nhẹ tay thôi.\n\n> **Kiểm tra:** Bạn thấy hai khe RAM.",
  ].join("\n\n");
  const editGuide = () => edit({ markdown: guide, language: "vi" });
  for (const change of [
    (a) => a.replace("> **Kiểm tra:** Bạn thấy hai khe RAM.", "Bạn thấy hai khe RAM."),
    (a) => a.replace("> **Cảnh báo:** Rút điện trước khi mở máy.\n\n", ""),
    (a) => a.replace("**Cảnh báo:**", "**Rút điện:**"),
    (a) => a.replace("- [ ] **Tua vít:** mở nắp máy\n", ""),
    (a) => a.replace("- [ ] **Tua vít:**", "- **Tua vít:**"),
  ]) {
    reply(change);
    result = await editGuide();
    assert.deepStrictEqual([result.applied, result.reason, result.markdown], [false, "unsafe", guide]);
  }
  reply((article) => article.replace("> **Mẹo:** Nhẹ tay thôi.\n\n", "").replace("Bạn thấy hai khe RAM.", "Hai khe RAM hiện ra."));
  result = await editGuide();
  assert(result.applied && !result.markdown.includes("Mẹo") && result.markdown.includes("Hai khe RAM hiện ra."));
  console.log("✓ warnings, checks and checklist items cannot be lost, but a repeated tip can be cut");

  for (const change of [
    (a) => a.replace("## Price", "## Cost"),
    (a) => a.slice(0, a.indexOf("## Price")),
    (a) => `${a}\n\n## Extra\n\nMore.`,
    () => "Sorry, I cannot do that.",
  ]) {
    reply(change);
    result = await edit();
    assert.deepStrictEqual([result.applied, result.reason, result.markdown], [false, "unsafe", draft]);
  }
  reply(() => { throw new Error("overloaded"); });
  result = await edit();
  assert.deepStrictEqual([result.applied, result.reason, result.markdown], [false, "failed", draft]);
  console.log("✓ a changed structure or a failed request returns the draft");

  reply((article, call) => {
    if (call === 1) throw new AIError("daily quota", "quota_exceeded", false, undefined, undefined, 429);
    return article.replace("Speed is important. ", "");
  });
  assert.strictEqual((await edit()).applied, true);
  assert.deepStrictEqual(requests.map((r) => r.modelOverride), ["quality", "gemini-3.5-flash-lite"]);
  console.log("✓ without quota the fast model edits");

  const controller = new AbortController();
  reply(() => { controller.abort(); throw new Error("stopped"); });
  await assert.rejects(edit({ signal: controller.signal }));
  console.log("✓ a cancelled request stops");

  const vi = "Mở đầu cho bạn đọc.\n\n## Giá\n\nỔ này nhanh, máy tính chạy mượt.";
  reply((article) => article.replace("Ổ này nhanh", "Mình đã đo, ổ này nhanh"));
  assert.strictEqual((await editArticle({ markdown: vi, title: "T", language: "vi" })).applied, false);
  console.log("✓ invented experience is also caught in Vietnamese");

  const rebuilt = withMarkdown({ markdown: "old", wordCount: 1, estimatedReadingTime: 1, blocks: [], html: "<p>old</p>" }, "## New\n\nText here.");
  assert(rebuilt.html.includes("New") && !rebuilt.html.includes("old") && rebuilt.blocks.length > 0);
  assert.strictEqual(rebuilt.wordCount, 4);
  assert(WorkflowDispatchInputSchema.shape.enableEditorPass);
  console.log("✓ the pipeline rebuilds everything that comes from the text");
}

main().then(
  () => { console.log("Article editor tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
