// Covers: admin-only course categories, private lists, password change,
// comment replies/saving, and page-cache refresh after content changes.
// Runs offline: every database call used here is stubbed.
process.env.SECRET_KEY = "offline-test-secret";
process.env.WEBHOOK_SECRET = "offline-webhook-secret";
process.env.NODE_ENV = "test";

const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");

const { User, Notification, Sub, Media, Comment } = require("../models");
const { postService, postReviewService, courseCategoryService } = require("../services");
const controllers = require("../controllers");

const id = () => new mongoose.Types.ObjectId();
const member = { _id: id(), email: "member@example.com", role: 0, activate: true };
const admin = { _id: id(), email: "admin@example.com", role: 1, activate: true };
const token = (user) => jwt.sign({ email: user.email }, process.env.SECRET_KEY);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

User.findOne = ({ email }) => ({
  select: async () => [member, admin].find((u) => u.email === email) || null,
});

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
  });
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

let base;
async function call(method, path, { user, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { Authorization: `Bearer ${token(user)}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("Course categories: members get 403, admins can write", async () => {
  courseCategoryService.createCourseCategory = async (data) => data;
  courseCategoryService.updateCourseCategory = async () => ({});
  courseCategoryService.deleteCourseCategory = async () => ({});
  const writes = [
    ["POST", "/courseCategory/create"],
    ["PATCH", `/courseCategory/update/${id()}`],
    ["DELETE", `/courseCategory/delete/${id()}`],
  ];
  for (const [method, path] of writes) {
    const body = { name: "Backend" };
    assert.equal((await call(method, path, { body })).status, 401, `${path} anonymous`);
    assert.equal((await call(method, path, { user: member, body })).status, 403, `${path} member`);
    assert.ok((await call(method, path, { user: admin, body })).status < 300, `${path} admin`);
  }
});

test("Notifications and subs need a login and return only the caller's own", async () => {
  let filter;
  Notification.find = (f) => ((filter = f), { sort: () => ({ limit: async () => [] }) });
  Notification.countDocuments = async (f) => (assert.equal(String(f.user), String(member._id)), 0);
  Sub.find = async (f) => ((filter = f), []);
  for (const path of ["/notification", "/sub"]) {
    filter = null;
    assert.equal((await call("GET", path)).status, 401);
    assert.equal(filter, null, "no query without a login");
    assert.equal((await call("GET", path, { user: member })).status, 200);
    assert.equal(String(filter.user), String(member._id));
  }
});

test("The full media list is admin only", async () => {
  Media.find = async () => [];
  assert.equal((await call("GET", "/media")).status, 401);
  assert.equal((await call("GET", "/media", { user: member })).status, 403);
  assert.equal((await call("GET", "/media", { user: admin })).status, 200);
});

test("Password change: validates, checks the current password, stores a hash", async () => {
  const stored = { ...member, password: await bcrypt.hash("old-password", 4) };
  let saved = null;
  User.findById = async () => stored;
  User.findByIdAndUpdate = async (_id, update) => ((saved = update.$set), stored);
  const change = (body, user = member) => call("PATCH", "/user/changePassword", { user, body });

  assert.equal((await change({}, null)).status, 401);
  assert.equal((await change({ currentPassword: "old-password", newPassword: "abc" })).status, 400);
  assert.equal((await change({ currentPassword: { $ne: "" }, newPassword: "new-password" })).status, 400);
  const wrong = await change({ currentPassword: "nope-nope", newPassword: "new-password" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.message, "Current password is incorrect");
  assert.equal(saved, null, "nothing saved on failure");

  assert.equal((await change({ currentPassword: "old-password", newPassword: "new-password" })).status, 200);
  assert.ok(await bcrypt.compare("new-password", saved.password));

  let last;
  for (let i = 0; i < 11; i++) last = await change({ currentPassword: "nope-nope", newPassword: "new-password" });
  assert.equal(last.status, 429, "repeated wrong guesses are blocked");
});

test("Comments: saving works and replies load page by page", async () => {
  Comment.collection.insertOne = async () => ({ acknowledged: true });
  const voter = id();
  const comment = new Comment({ _id: id(), content: "hi", author: member._id, post: id(), upvotes: [voter] });
  await comment.save();
  assert.equal(comment.score, 1);

  const all = Array.from({ length: 7 }, (_, i) => ({ _id: id(), upvotes: [], createdAt: new Date(), n: i }));
  Comment.find = () => {
    let skip = 0;
    let limit = Infinity;
    const query = {
      populate: () => query,
      sort: () => query,
      skip: (n) => ((skip = n), query),
      limit: (n) => ((limit = n), query),
      lean: async () => all.slice(skip, skip + limit),
    };
    return query;
  };
  Comment.countDocuments = async () => all.length;

  const page = await call("GET", `/comments/${id()}/replies?skip=3&limit=2`);
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.data.replies.map((r) => r.n), [3, 4]);
  assert.equal(page.body.data.hasMore, true);
  const rest = await call("GET", `/comments/${id()}/replies?skip=5&limit=5`);
  assert.equal(rest.body.data.hasMore, false);
  assert.equal((await call("GET", "/comments/not-an-id/replies")).status, 400);
  assert.equal((await call("GET", `/comments/getPostComments?postId=${id()}`)).status, 200);
});

test("Publishing refreshes pages once per burst; saved edits and failures do not", async () => {
  const received = [];
  const frontend = await listen((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ url: req.url, raw, signature: req.headers["x-webhook-signature"] });
      res.end("{}");
    });
  });
  process.env.ROOT_FRONTEND = `${urlOf(frontend)}/`;
  let post = { author: member._id, published: false, translations: [{ locale: "en", published: false }] };
  postService.getPostById = async () => post;
  postService.updatePost = async () => ({});
  postReviewService.approve = async () => ({ publicPath: "/post/t" });
  const save = (user) => call("PATCH", "/post/update", { user, body: { postId: String(id()), title: "T" } });

  assert.equal((await save(member)).status, 200);
  post = { ...post, published: true };
  assert.equal((await save(member)).status, 200);
  const publish = () => call("POST", "/post/public", { user: member, body: { publicInfo: { postId: String(id()) } } });
  post = { ...post, author: id() };
  assert.equal((await publish()).status, 403);
  await wait(3300);
  assert.equal(received.length, 0, "saved edits and rejected requests send nothing");

  post = { ...post, author: member._id };
  const approve = () => call("POST", `/post/reviews/${id()}/approve`, { user: admin, body: { locale: "en", revision: "r" } });
  assert.equal((await approve()).status, 200);
  await approve();
  await approve();
  await wait(3300);
  assert.equal(received.length, 1, "a burst sends one request");
  const [{ url, raw, signature }] = received;
  assert.equal(url, "/api/revalidate");
  assert.equal(JSON.parse(raw).model, "post");
  const expected = crypto.createHmac("sha256", process.env.WEBHOOK_SECRET).update(raw).digest("hex");
  assert.equal(signature, `sha256=${expected}`);
  frontend.close();
});

(async () => {
  const app = express();
  app.use(express.json());
  for (const name of ["CourseCategory", "Notification", "Sub", "Media", "User", "Comment", "Post", "PostReview"]) {
    app.use("/", new controllers[`${name}Controller`]()._router);
  }
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = await listen(app);
  base = urlOf(server);

  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failed++;
      console.error(`  ✗ ${name}\n    ${error.stack}`);
    }
  }
  console.log(`\nResults: ${tests.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
