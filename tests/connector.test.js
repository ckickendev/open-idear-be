require("ts-node/register");
/**
 * Claude connector (/mcp): offline test. Mongoose models are stubbed; no database is used.
 * Run: node -r ts-node/register tests/connector.test.js
 */
process.env.SECRET_KEY = process.env.SECRET_KEY || "connector-test-secret";
process.env.ROOT_FRONTEND = "http://localhost:3000";

const assert = require("assert");
const express = require("express");
const mongoose = require("mongoose");
const { Category, ConnectorKey, User, Post, PostTranslation } = require("../models");
const { connectorKeyService, postReviewService, postService } = require("../services");
const { imageImportService } = require("../services/imageImport.service");
const ConnectorController = require("../controllers/connector.controller");

const userId = new mongoose.Types.ObjectId();
const postId = new mongoose.Types.ObjectId();
const updatedAt = new Date("2026-01-01T00:00:00.000Z");
const query = (value) => {
  const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: async () => value };
  return chain;
};

let storedKey = null;
let user = { _id: userId, role: 0, activate: true, del_flag: 0 };
let post = { _id: postId, published: false };
let translation;
let saved = null;

ConnectorKey.findOneAndUpdate = (filter, update) => {
  storedKey = { _id: filter._id, ...update.$set };
  return query(storedKey);
};
ConnectorKey.findById = () => query(storedKey);
ConnectorKey.updateOne = async () => {};
ConnectorKey.deleteOne = async () => { storedKey = null; };
User.findById = () => query(user);
Post.findOne = (filter) =>
  query(String(filter.author) === String(userId) && String(filter._id) === String(postId) ? post : null);
PostTranslation.find = () => query([translation]);
PostTranslation.findOne = () => query(translation);
postService.addPost = async (input) => { saved = input; return { _id: postId }; };
postService.updatePost = async (_id, changes) => { saved = changes; };

const resetTranslation = () => ({
  postId, locale: "en", title: "Draft", description: "", slug: "draft", content: "<p>Hi</p>", published: false, updatedAt,
});

async function main() {
  const app = express();
  app.use(express.json());
  app.use("/", new ConnectorController()._router);
  const listener = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const url = `http://127.0.0.1:${listener.address().port}/mcp`;

  const rpc = async (key, method, params) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const call = async (key, name, args) => (await rpc(key, "tools/call", { name, arguments: args })).body.result;

  try {
    const { key } = await connectorKeyService.createKey(userId);
    assert(!JSON.stringify(storedKey).includes(key), "the plain key must not be stored");

    const missing = await rpc(null, "tools/list", {});
    assert.strictEqual(missing.status, 401);
    assert.strictEqual(missing.headers.get("www-authenticate"), null);
    assert.strictEqual((await rpc(`${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`, "tools/list", {})).status, 401);
    user = { ...user, activate: false };
    assert.strictEqual((await rpc(key, "tools/list", {})).status, 401, "locked accounts are refused");
    user = { ...user, activate: true };
    console.log("✓ key authentication");

    const tools = (await rpc(key, "tools/list", {})).body.result.tools.map((t) => t.name).sort();
    assert.deepStrictEqual(tools, [
      "create_draft", "get_article", "import_image", "list_categories", "search_articles", "search_images", "submit_for_review", "update_draft",
    ]);
    console.log("✓ exposes no tool that publishes or deletes");

    translation = resetTranslation();
    const created = await call(key, "create_draft", {
      title: "T",
      content: "## Hello\n\nText <script>alert(1)</script>",
      author: "someone-else",
      published: true,
    });
    assert(!created.isError, JSON.stringify(created));
    assert.strictEqual(String(saved.author), String(userId));
    assert.strictEqual(saved.published, undefined);
    assert(saved.content.includes("<h2>Hello</h2>") && !saved.content.includes("script"));
    assert(JSON.parse(created.content[0].text).url.endsWith(`/create?id=${postId}&locale=en`));
    console.log("✓ create_draft converts, sanitizes and ignores author/published");

    const edit = { id: String(postId), last_updated: updatedAt.toISOString(), title: "New" };
    const refused = async (args, pattern) => {
      saved = null;
      const result = await call(key, "update_draft", args);
      assert(result.isError && pattern.test(result.content[0].text), JSON.stringify(result));
      assert.strictEqual(saved, null, "nothing may be written");
    };
    await refused({ ...edit, last_updated: "2025-01-01T00:00:00.000Z" }, /changed after you read it/);
    await refused({ ...edit, id: String(new mongoose.Types.ObjectId()) }, /no draft/);
    translation = { ...resetTranslation(), published: true };
    await refused(edit, /published/);
    translation = resetTranslation();
    post = { ...post, published: true };
    await refused(edit, /published/);
    post = { ...post, published: false };
    assert(!(await call(key, "update_draft", edit)).isError);
    assert.deepStrictEqual(saved, { title: "New" });
    console.log("✓ update_draft refuses stale, foreign and published articles");

    const stored = "https://res.cloudinary.com/demo/image/upload/a.jpg";
    let imported = stored;
    imageImportService.importFromExternalUrl = async (input) => {
      assert.strictEqual(input.userId, String(userId));
      return { url: imported };
    };
    const picture = { url: "https://upload.wikimedia.org/a.jpg", author: "Shinji", attribution_url: "https://commons.wikimedia.org/a" };
    assert.deepStrictEqual(JSON.parse((await call(key, "import_image", picture)).content[0].text), { url: stored });
    assert((await call(key, "import_image", { url: "https://example.com/a.jpg" })).isError, "unknown hosts are refused");
    imported = picture.url;
    assert((await call(key, "import_image", picture)).isError, "a failed copy must not return the outside link");
    console.log("✓ import_image only returns our own copy");

    const categoryId = String(new mongoose.Types.ObjectId());
    let submitted = null;
    Category.exists = async ({ _id }) => (String(_id) === categoryId ? { _id } : null);
    postReviewService.submit = async (...args) => { submitted = args; };
    const finished = { id: String(postId), last_updated: updatedAt.toISOString(), category_id: categoryId };
    const notSubmitted = async (args, pattern) => {
      const result = await call(key, "submit_for_review", args);
      assert(result.isError && pattern.test(result.content[0].text), JSON.stringify(result));
      assert.strictEqual(submitted, null, "nothing may be submitted");
    };
    await notSubmitted({ ...finished, last_updated: "2025-01-01T00:00:00.000Z" }, /changed after you read it/);
    await notSubmitted({ ...finished, id: String(new mongoose.Types.ObjectId()) }, /no draft/);
    await notSubmitted({ ...finished, category_id: String(new mongoose.Types.ObjectId()) }, /no category/);
    await notSubmitted({ ...finished, cover: { url: picture.url } }, /import_image/);
    translation = { ...resetTranslation(), published: true };
    await notSubmitted(finished, /published/);
    translation = resetTranslation();
    const sent = await call(key, "submit_for_review", {
      ...finished,
      cover: { url: stored, author: "Shinji", license: "CC BY 2.0", attribution_url: picture.attribution_url },
    });
    assert(!sent.isError, JSON.stringify(sent));
    assert.strictEqual(JSON.parse(sent.content[0].text).status, "waiting_for_review");
    assert.deepStrictEqual(submitted, [
      String(postId),
      {
        category: categoryId,
        image: { url: stored, author: "Shinji", license: "CC BY 2.0", attributionUrl: picture.attribution_url },
      },
      "en",
      submitted[3],
    ]);
    assert.strictEqual(String(submitted[3]), String(userId));
    console.log("✓ submit_for_review only sends the author's own finished draft");

    await connectorKeyService.revokeKey(userId);
    assert.strictEqual((await rpc(key, "tools/list", {})).status, 401);
    console.log("✓ revoked keys stop working");
  } finally {
    listener.close();
  }
}

main().then(
  () => { console.log("Connector tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
