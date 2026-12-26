require("ts-node/register");
/**
 * A cover keeps the author, licence and source link that its licence asks for. Offline.
 * Run: node -r ts-node/register tests/coverCredit.test.js
 */
const assert = require("assert");
const { normalizeHeroMetadata, coverFromHero } = require("../utils/articleContract");
const { downloadCandidates } = require("../services/imageImport.service");
const { Post, PostTranslation, PostDraft, Media } = require("../models");
const postService = require("../services/post.services");
const { articleVersionService } = require("../services/articleVersion.services");

const OLD = "https://res.cloudinary.com/x/image/upload/old.jpg";
const NEW = "https://res.cloudinary.com/x/image/upload/new.jpg";
const credit = { author: "Jane Doe", license: "CC BY 2.0", attributionUrl: "https://example.com/photo" };
const POST = "64b000000000000000000001";
const MEDIA = "64b000000000000000000002";

async function publish(image, { post = {}, heroSrc = OLD } = {}) {
  const hero = { image: { src: heroSrc, ...credit } };
  const lean = (value) => ({ lean: async () => value, select: () => ({ lean: async () => value }) });
  let saved;
  let savedTranslation;
  Post.findById = () => lean({ _id: POST, title: "T", content: "<p>Text</p>", category: MEDIA, published: true, hero, ...post });
  PostTranslation.findOne = () => lean(null);
  PostDraft.findById = () => lean(null);
  PostTranslation.findOneAndUpdate = async (_q, update) => { savedTranslation = update.$set; };
  Post.findByIdAndUpdate = async (_id, update) => { saved = update; return {}; };
  Media.findById = () => Object.assign(Promise.resolve({ url: OLD }), lean({ url: OLD }));
  articleVersionService.ensureInitialVersion = async () => {};
  articleVersionService.recordLiveText = async () => {};
  await postService.publicPost(POST, { image }, "en");
  return { saved, savedTranslation };
}

async function main() {
  const { heroObj } = normalizeHeroMetadata({ title: "T", image: { src: NEW, alt: "A", ...credit, extra: "x" } }, undefined, "T");
  assert.deepStrictEqual(heroObj.image, { src: NEW, alt: "A", ...credit });
  const unsafe = normalizeHeroMetadata({ image: { src: NEW, attributionUrl: "javascript:alert(1)" } }, undefined, "T");
  assert.strictEqual(unsafe.heroObj.image.attributionUrl, undefined);
  assert.deepStrictEqual(coverFromHero([undefined, heroObj], "T"), { url: NEW, description: "A", ...credit });
  assert.strictEqual(coverFromHero([{ image: { src: "" } }], "T"), null);
  console.log("✓ the credit is cleaned, saved and returned with the cover");

  let result = await publish({ url: NEW, ...credit });
  for (const update of [result.saved, result.savedTranslation]) {
    assert.strictEqual(update["hero.image.src"], NEW);
    assert.strictEqual(update["hero.image.author"], credit.author);
    assert.strictEqual(update["hero.image.attributionUrl"], credit.attributionUrl);
  }
  result = await publish(NEW);
  assert.strictEqual(result.saved["hero.image.author"], "");
  result = await publish(OLD);
  assert.strictEqual("hero.image.author" in result.saved, false);
  console.log("✓ a new cover never keeps the credit of the old one");

  result = await publish(NEW, { post: { image: MEDIA } });
  assert.strictEqual(result.saved.image, null);
  result = await publish(OLD, { post: { image: MEDIA } });
  assert.strictEqual("image" in result.saved, false);
  result = await publish(MEDIA, { heroSrc: NEW });
  assert.strictEqual(result.saved.image, MEDIA);
  assert.strictEqual(result.saved["hero.image.author"], "");
  console.log("✓ a stock photo replaces an uploaded cover");

  const base = "https://upload.wikimedia.org/wikipedia/commons";
  assert.deepStrictEqual(downloadCandidates(base + "/c/c9/A_b.jpg?utm=1"), [base + "/thumb/c/c9/A_b.jpg/1920px-A_b.jpg", base + "/c/c9/A_b.jpg?utm=1"]);
  assert.deepStrictEqual(downloadCandidates(NEW), [NEW]);
  console.log("✓ large Wikimedia originals are not downloaded in full");
}

main().then(
  () => { console.log("Cover credit tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
