require("ts-node/register");
/**
 * What may be published, and what must stay the same afterwards. Offline.
 * Run: node -r ts-node/register tests/publishRules.test.js
 */
const assert = require("assert");
const { Post, PostTranslation, PostDraft, ArticleVersion, Category } = require("../models");
const postService = require("../services/post.services");
const { articleVersionService } = require("../services/articleVersion.services");

const POST = "64b000000000000000000001";
const CATEGORY = "64b000000000000000000002";
const FIRST = new Date("2026-01-01");
const query = (value) => Object.assign(Promise.resolve(value), { lean: async () => value });

let savedPost;
let savedTranslation;
let storedDraft;
let recorded;
function stub({ post = {}, translation = null, publishedCount = 0, changes = null } = {}) {
  storedDraft = changes && { _id: `${POST}:en`, updatedAt: FIRST, changes };
  PostDraft.findById = () => query(storedDraft);
  PostDraft.updateOne = async (q, update) => { storedDraft = { _id: q._id, updatedAt: new Date(), ...update.$set }; };
  PostDraft.deleteOne = async (q) => {
    if (storedDraft && (!q.updatedAt || q.updatedAt === storedDraft.updatedAt)) storedDraft = null;
  };
  savedPost = savedTranslation = undefined;
  Post.findById = () => query({
    _id: POST, title: "Old title", slug: "old-title", content: "<p>Text</p>", category: CATEGORY, defaultLocale: "en", ...post,
  });
  Post.findByIdAndUpdate = async (_id, update) => ((savedPost = update), { ...update });
  PostTranslation.findOne = () => query(translation);
  PostTranslation.countDocuments = async () => publishedCount;
  PostTranslation.findOneAndUpdate = async (_q, update) => (savedTranslation = update.$set);
  articleVersionService.ensureInitialVersion = async () => {};
  recorded = [];
  articleVersionService.recordLiveText = async (_id, locale, changelog) => recorded.push(`${locale}: ${changelog}`);
}
const draft = { title: "Old title", slug: "old-title", content: "<p>Text</p>", description: "Old", published: false, publishedAt: null };
const live = { ...draft, published: true, publishedAt: FIRST };
const refused = (promise, pattern) => assert.rejects(promise, (e) => e.status === 400 && pattern.test(e.message));

async function main() {
  stub({ post: { published: true }, translation: live, changes: { title: "New title" } });
  await postService.publicPost(POST, {}, "en");
  assert.strictEqual(storedDraft, null);
  stub({ translation: { ...live, published: false } });
  await postService.updatePost(POST, { title: "New title" }, "en");
  assert.strictEqual(savedTranslation.slug, "old-title");
  stub({ translation: draft });
  await postService.updatePost(POST, { title: "New title" }, "en");
  assert.strictEqual(savedTranslation.slug, "new-title");
  console.log("✓ the address follows the title only until the first publication");

  stub({ translation: draft });
  await postService.publicPost(POST, {}, "en");
  assert(savedPost.publishedAt instanceof Date && savedTranslation.publishedAt instanceof Date);
  stub({ post: { published: true }, translation: live });
  await postService.publicPost(POST, {}, "en");
  assert.strictEqual(savedTranslation.publishedAt, FIRST);
  assert.strictEqual("publishedAt" in savedPost, false);
  stub({ translation: draft, publishedCount: 1 });
  await postService.publicPost(POST, {}, "en");
  assert.strictEqual("publishedAt" in savedPost, false);
  console.log("✓ an update keeps the first publication date");

  stub({ translation: { ...draft, content: "<p>&nbsp;</p>" } });
  await refused(postService.publicPost(POST, {}, "en"), /content/);
  stub({ translation: { ...draft, content: '<img src="https://x.co/a.png">' } });
  await postService.publicPost(POST, {}, "en");
  stub({ post: { category: null }, translation: draft });
  await refused(postService.publicPost(POST, {}, "en"), /category/);
  stub({ translation: draft });
  await refused(postService.publicPost(POST, { category: "" }, "en"), /category/);
  stub();
  await refused(postService.publicPost(POST, {}, "vi"), /language/);
  console.log("✓ content, a category and the language version are required to publish");

  const seo = { metaTitle: "T", metaDescription: "Written for search" };
  stub({ translation: { ...live, seo } });
  await postService.publicPost(POST, { description: "New" }, "en");
  assert.deepStrictEqual(savedTranslation.seo, { ...seo, metaDescription: "New" });
  stub({ translation: { ...live, seo } });
  await postService.publicPost(POST, { description: "Old" }, "en");
  assert.strictEqual(savedTranslation.seo, undefined);
  stub({ translation: { ...draft, seo } });
  await postService.updatePost(POST, { description: "New" }, "en");
  assert.strictEqual(savedTranslation.seo.metaDescription, "New");
  console.log("✓ the search description follows a changed description");

  const livePost = { published: true };
  const edit = (changes) => postService.updatePost(POST, changes, "en");
  stub({ post: livePost, translation: live });
  let result = await edit({ title: "New title", content: "<p>Half</p>" });
  assert.strictEqual(savedPost, undefined);
  assert.strictEqual(savedTranslation, undefined);
  assert.strictEqual(result.hasUnpublishedChanges, true);
  assert.deepStrictEqual({ ...storedDraft.changes, text: undefined }, { title: "New title", content: "<p>Half</p>", text: undefined });
  await edit({ description: "Newer" });
  assert.strictEqual(storedDraft.changes.title, "New title");
  result = await edit({ title: "Old title", content: "<p>Text</p>", description: "Old" });
  assert.strictEqual(result.hasUnpublishedChanges, false);
  assert.strictEqual(storedDraft, null);
  console.log("✓ edits to a live article wait in a draft, and undoing them removes it");

  const writes = [];
  stub({ post: livePost, translation: live, changes: { title: "New title", content: "<p>Half</p>" } });
  PostTranslation.findOneAndUpdate = async (_q, update) => (writes.push(update.$set), update.$set);
  await postService.publicPost(POST, {}, "en");
  assert.deepStrictEqual(recorded, ["en: Text before an update", "en: Published update"]);
  assert.strictEqual(writes[0].title, "New title");
  assert.strictEqual(writes[0].slug, "old-title");
  assert.strictEqual(writes[0].content, "<p>Half</p>");
  assert.strictEqual(storedDraft, null);
  stub({ post: livePost, translation: live, changes: { content: "<p></p>" } });
  await refused(postService.publicPost(POST, {}, "en"), /content/);
  assert.strictEqual(savedTranslation, undefined);
  assert(storedDraft);
  console.log("✓ publishing applies the draft, and a refused draft changes nothing");

  const AUTHOR = "64b000000000000000000004";
  const oldVersion = { _id: "v", articleId: POST, locale: "en", version: "1.0", html: "<p>First</p>", markdown: "" };
  const restore = (options) => articleVersionService.rollbackVersion(POST, AUTHOR, "1.0", "", options);
  stub({ post: { ...livePost, author: AUTHOR }, translation: live });
  ArticleVersion.findOne = () => query(oldVersion);
  ArticleVersion.create = async () => assert.fail("nothing is published yet");
  PostDraft.exists = async () => storedDraft;
  result = await restore({ locale: "vi" });
  assert.strictEqual(result.pendingPublish, true);
  assert.strictEqual(result.locale, "en");
  assert.strictEqual(savedPost, undefined);
  assert.strictEqual(storedDraft.changes.content, "<p>First</p>");
  assert.strictEqual(storedDraft.restoredFrom, "1.0");
  await assert.rejects(restore(), (error) => error.status === 409);
  await restore({ overwriteDraft: true });
  console.log("✓ restoring an old version of a live article waits in the draft");

  const OTHER = "64b000000000000000000003";
  Category.findOne = () => ({ select: () => query({ _id: OTHER }) });
  stub({ post: livePost, translation: draft });
  await edit({ content: "<p>Private</p>", category: OTHER });
  assert.strictEqual(savedTranslation.content, "<p>Private</p>");
  assert.strictEqual("category" in savedPost.$set, false);
  assert.deepStrictEqual(Object.keys(storedDraft.changes), ["category"]);
  console.log("✓ a private language version cannot change what a live one shows");

  for (const Model of [Post, PostTranslation]) {
    const errors = new Model({ content: "<p></p>", text: "" }).validateSync()?.errors || {};
    assert(!errors.text && !errors.content);
  }
  console.log("✓ a draft without text can be saved");
}

main().then(
  () => { console.log("Publish rule tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
