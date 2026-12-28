require("ts-node/register");
/**
 * An article becomes public only when an admin approves what they have read. Offline.
 * Run: node -r ts-node/register tests/postReview.test.js
 */
process.env.SECRET_KEY = "offline-test-secret";
process.env.WEBHOOK_SECRET = "";

const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { User, Notification, PostReview, PostDraft, PostTranslation, Post, Series } = require("../models");
const postService = require("../services/post.services");
const { articleVersionService } = require("../services/articleVersion.services");
const controllers = require("../controllers");

const id = () => new mongoose.Types.ObjectId();
const author = { _id: id(), email: "author@example.com", role: 0, activate: true };
const other = { _id: id(), email: "other@example.com", role: 0, activate: true };
const admin = { _id: id(), email: "admin@example.com", role: 1, activate: true };
const POST = String(id());

const query = (value) => {
  const q = { select: () => q, sort: () => q, limit: () => q, populate: () => q, lean: async () => value };
  return q;
};

let article;
let review;
let sent;
let published;
let saved;
function reset(changes = {}) {
  article = {
    _id: POST, title: "Title", content: "<p>Text</p>", description: "D", category: { _id: id(), name: "C" },
    author: { _id: author._id }, published: false, activeLocale: "en", slug: "title", hasUnpublishedChanges: false, ...changes,
  };
  review = null;
  sent = [];
  published = [];
  saved = [];
}

const matches = (filter) => review && review._id === filter._id && (!filter.status || review.status === filter.status);
PostReview.findById = (_id) => query(review?._id === _id ? review : null);
PostReview.updateOne = async (filter, update, options = {}) => {
  if (!matches(filter) && !options.upsert) return { matchedCount: 0 };
  review = { ...review, _id: filter._id, ...update.$set };
  return { matchedCount: 1 };
};
PostReview.findOneAndUpdate = (filter, update) => {
  const before = review;
  review = { ...review, _id: filter._id, ...update.$set };
  return query(before);
};
PostReview.deleteOne = async (filter) => {
  if (!matches(filter)) return { deletedCount: 0 };
  review = null;
  return { deletedCount: 1 };
};
PostReview.find = () => query(review?.status === "pending" ? [review] : []);
PostDraft.findById = () => query(null);
PostDraft.find = () => query([]);
PostTranslation.findOne = () => query({ slug: "title" });
PostTranslation.find = () => query([]);
Post.find = () => query(article.del_flag === 1 ? [] : [{ ...article, published: false }]);
User.findOne = ({ email }) => ({ select: async () => [author, other, admin].find((u) => u.email === email) || null });
User.find = () => query([{ _id: admin._id }]);
Notification.insertMany = async (docs) => sent.push(...docs);
Notification.create = async (doc) => {
  assert.equal(new Notification(doc).validateSync(), undefined);
  sent.push(doc);
};
Notification.updateMany = async () => ({});
postService.getPostById = async (postId) => (String(postId) === POST ? { ...article } : null);
postService.getPostToEdit = async (postId) => (String(postId) === POST ? { ...article } : null);
postService.updatePost = async (_id, changes) => (saved.push(changes), Object.assign(article, changes));
postService.publicPost = async (_id, info, locale) => (published.push(locale), (article.published = true));
postService.updateStatusPost = async (_id, value) => ({ published: value });

let base;
async function call(method, path, user, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { Authorization: `Bearer ${jwt.sign({ email: user.email }, process.env.SECRET_KEY)}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const finish = (user = author, info = {}) =>
  call("POST", "/post/public", user, { publicInfo: { postId: POST, locale: "en", ...info } });
const open = () => call("GET", `/post/reviews/${POST}?locale=en`, admin);
const approve = (revision, user = admin) => call("POST", `/post/reviews/${POST}/approve`, user, { locale: "en", revision });
const reject = (note, user = admin) => call("POST", `/post/reviews/${POST}/reject`, user, { locale: "en", note });

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("finishing an article never publishes it, for authors and admins alike", async () => {
  for (const user of [author, admin]) {
    reset();
    const res = await finish(user);
    assert.equal(res.status, 200);
    assert.equal(res.body.review.status, "pending");
    assert.deepEqual(published, []);
    assert.deepEqual(sent.map((n) => [n.type, String(n.user)]), [["post_submitted", String(admin._id)]]);
    await finish(user);
    assert.equal(sent.length, 1, "sending it again does not notify twice");
  }
  assert.equal((await finish(other)).status, 403);
});

test("an incomplete article cannot be finished", async () => {
  for (const missing of [{ title: " " }, { content: "<p></p>" }, { category: null }, { isNewTranslation: true }]) {
    reset(missing);
    assert.equal((await finish()).status, 400);
    assert.equal(review, null);
  }
  reset({ del_flag: 1 });
  assert.equal((await finish()).status, 404);
});

test("publish details are saved with the article, so the admin sees them", async () => {
  reset({ image: { url: "https://x.co/a.png" } });
  await finish(author, { description: "New", image: "https://x.co/a.png" });
  assert.deepEqual(saved, [{ description: "New" }], "an unchanged cover keeps its credit");
  await finish(author, { image: null });
  assert.deepEqual(saved[1], { image: null });
});

test("nobody can publish past the review", async () => {
  for (const user of [author, admin]) {
    for (const value of [true, "true", 1]) {
      reset();
      const res = await call("PATCH", `/post/changePublicManager?id=${POST}&locale=en`, user, { published: value });
      assert.equal(res.status, 409);
      assert.equal(res.body.code, "REVIEW_REQUIRED");
    }
  }
  assert.equal((await call("PATCH", `/post/status/${POST}`, admin, {})).status, 409);
  article.published = true;
  assert.equal((await call("PATCH", `/post/changePublicManager?id=${POST}`, author, { published: false })).status, 200);

  Post.findById = async () => ({ _id: POST, author: author._id, published: true });
  await assert.rejects(
    articleVersionService.createNewVersion(POST, String(author._id), { html: "<p>Sneaky</p>" }),
    (error) => error.status === 409
  );
});

test("only admins can read the queue and decide", async () => {
  reset();
  await finish();
  for (const [user, status] of [[null, 401], [author, 403]]) {
    assert.equal((await call("GET", "/post/reviews", user)).status, status);
    assert.equal((await call("GET", `/post/reviews/${POST}?locale=en`, user)).status, status);
    assert.equal((await approve("x", user)).status, status);
    assert.equal((await reject("x", user)).status, status);
  }
  assert.equal((await call("GET", "/post/reviews", admin)).body.reviews.length, 1);
  assert.equal((await call("GET", `/post/reviews/${POST}`, admin)).status, 400, "the language is required");
  article.del_flag = 1;
  assert.equal((await call("GET", "/post/reviews", admin)).body.reviews.length, 0, "not from the trash");
});

test("approval publishes once and tells the author", async () => {
  reset();
  await finish();
  const { body } = await open();
  const res = await approve(body.revision);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.publicPath, "/post/title");
  assert.deepEqual(published, ["en"]);
  assert.equal(review.status, "approved");
  const news = sent.at(-1);
  assert.deepEqual([news.type, String(news.user), news.path], ["post_approved", String(author._id), "/post/title"]);
  assert.equal((await approve(body.revision)).status, 409, "it no longer waits");
});

test("an article that changed after the admin opened it is not published", async () => {
  reset();
  await finish();
  const { body } = await open();
  article.content = "<p>Something else</p>";
  assert.equal((await approve(body.revision)).status, 409);
  assert.equal((await approve(undefined)).status, 409);
  assert.deepEqual(published, []);
  assert.equal((await approve((await open()).body.revision)).status, 200);
});

test("a draft that was not finished cannot be approved, a hidden article can come back", async () => {
  reset();
  assert.equal((await approve((await open()).body.revision)).status, 409);
  reset({ translation: { publishedAt: new Date() } });
  assert.equal((await approve((await open()).body.revision)).status, 200);
});

test("sending back needs a reason, and the author can finish again", async () => {
  reset();
  await finish();
  assert.equal((await reject("  ")).status, 400);
  assert.equal((await reject("x".repeat(1001))).status, 400);
  assert.equal((await reject("Add sources")).status, 200);
  assert.deepEqual([review.status, review.note], ["rejected", "Add sources"]);
  assert.deepEqual([sent.at(-1).type, sent.at(-1).note], ["post_rejected", "Add sources"]);
  assert.deepEqual(published, []);
  assert.equal((await reject("Again")).status, 409);
  const again = await finish();
  assert.deepEqual([again.body.review.status, again.body.review.note], ["pending", ""]);
});

test("edits to a live article are reviewed too; without edits there is nothing to review", async () => {
  reset({ published: true, hasUnpublishedChanges: true });
  assert.equal((await finish()).body.review.status, "pending");
  assert.deepEqual(published, []);
  reset({ published: true });
  assert.equal((await finish()).body.review, null);
  assert.equal(sent.length, 0);
});

test("the author can take the article back", async () => {
  reset();
  const withdraw = (user) => call("POST", "/post/withdrawReview", user, { postId: POST, locale: "en" });
  assert.equal((await withdraw(author)).status, 409);
  await finish();
  assert.equal((await withdraw(other)).status, 403);
  assert.equal((await withdraw(author)).status, 200);
  assert.equal(review, null);
});

test("a failed notification does not undo the decision", async () => {
  reset();
  await finish();
  const { create } = Notification;
  Notification.create = async () => { throw new Error("down"); };
  assert.equal((await approve((await open()).body.revision)).status, 200);
  Notification.create = create;
  assert.equal(review.status, "approved");
});

test("series: only an allowed one, and a missing one is refused", async () => {
  reset();
  Series.exists = async () => ({ _id: id() });
  Series.findByIdAndUpdate = async () => null;
  assert.equal((await finish(author, { series: String(id()) })).status, 404);
  assert.equal(review, null);
});

async function main() {
  const app = express();
  app.use(express.json());
  app.use(new controllers.PostController()._router);
  app.use(new controllers.PostReviewController()._router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed++;
      console.error(`✗ ${name}\n`, error);
    }
  }
  process.exit(failed ? 1 : 0);
}
main();
