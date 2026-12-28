// Covers: no free access to paid courses, series ownership, and saving shop
// products/categories. Runs offline: every database call used here is stubbed.
process.env.SECRET_KEY = "offline-test-secret";
process.env.WEBHOOK_SECRET = "";
process.env.NODE_ENV = "test";
delete process.env.ALLOW_DEMO_PAYMENT;

const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const { User, Course, Enrollment, Payment, Series, ShopCategory, ShopProduct } = require("../models");
const { paymentService, postService, postReviewService } = require("../services");
const controllers = require("../controllers");

const id = () => new mongoose.Types.ObjectId();
const member = { _id: id(), email: "member@example.com", role: 0, activate: true };
const other = { _id: id(), email: "other@example.com", role: 0, activate: true };
const admin = { _id: id(), email: "admin@example.com", role: 1, activate: true };

User.findOne = ({ email }) => ({
  select: async () => [member, other, admin].find((u) => u.email === email) || null,
});

let base;
async function call(method, path, user, body) {
  const token = user && jwt.sign({ email: user.email }, process.env.SECRET_KEY);
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("Direct enroll works for free courses and is refused for paid ones", async () => {
  let created = 0;
  let existing = null;
  let course;
  Course.findOne = async () => course;
  Course.findByIdAndUpdate = async () => ({});
  User.findByIdAndUpdate = async () => ({});
  Enrollment.findOne = async () => existing;
  Enrollment.create = async (doc) => (created++, doc);
  const enroll = async (price, discountPrice = 0) => {
    course = { _id: id(), status: "published", price, discountPrice };
    return (await call("POST", "/course/enroll", member, { courseId: String(course._id) })).status;
  };
  assert.equal(await enroll(100000), 403);
  assert.equal(await enroll(100000, 50000), 403);
  assert.equal(created, 0);
  assert.equal(await enroll(0), 200);
  assert.equal(created, 1);
  existing = { _id: id() };
  assert.equal(await enroll(100000), 200, "existing students keep access");
  assert.equal(created, 1);
});

test("Demo checkout: only free orders, unless enabled outside production", async () => {
  let cart;
  let created = 0;
  let payment;
  let completed = 0;
  User.findById = () => ({ select: () => ({ populate: async () => ({ cart, enrolledCourses: [] }) }) });
  Payment.create = async (doc) => (created++, doc);
  Payment.findById = () => {
    const query = Promise.resolve(payment);
    query.populate = async () => payment;
    return query;
  };
  paymentService._processEnrollments = async () => (completed++, { status: "paid" });
  const checkout = async (gateway, ...prices) => {
    cart = prices.map((price) => ({ _id: id(), title: "C", price, discountPrice: 0 }));
    return (await call("POST", "/checkout/create", member, { gateway })).status;
  };
  const complete = async (paymentGateway, amount, owner = member) => {
    payment = { _id: id(), user: owner._id, courses: [], amount, paymentGateway };
    return (await call("POST", "/payment/demo-success", member, { paymentId: String(payment._id) })).status;
  };

  assert.equal(await checkout("demo", 100000), 403);
  assert.equal(await checkout(undefined, 100000), 403, "no gateway given");
  assert.equal(await checkout("anything", 100000), 403, "unknown gateway");
  assert.equal(await checkout("demo", 100000, -100000), 403, "a negative price cannot cancel out a paid one");
  assert.equal(created, 0);
  assert.equal(await complete("demo", 100000), 403, "old pending demo order");
  assert.equal(await complete("payos", 100000), 400, "unpaid bank transfer");
  assert.equal(await complete("demo", 0, other), 400, "someone else's order");
  assert.equal(completed, 0);

  assert.equal(await checkout("demo", 0), 201);
  assert.equal(await complete("demo", 0), 200);

  process.env.ALLOW_DEMO_PAYMENT = "true";
  assert.equal(await complete("demo", 100000), 200, "enabled for local testing");
  assert.equal(await complete("payos", 100000), 400, "bank transfers still cannot use demo");
  process.env.NODE_ENV = "production";
  assert.equal(await checkout("demo", 100000), 403, "production ignores the switch");
  assert.equal(await complete("demo", 100000), 403);
  process.env.NODE_ENV = "test";
  delete process.env.ALLOW_DEMO_PAYMENT;
});

test("Series can only be changed by their owner or an admin", async () => {
  let saved = 0;
  let found = true;
  const seriesId = String(id());
  Series.findById = async () =>
    found
      ? { _id: seriesId, user: member._id, save: async () => saved++, populate: async () => ({ _id: seriesId }) }
      : null;
  const writes = [
    ["PATCH", "/series/edit", { seriesId, title: "New" }],
    ["PATCH", "/series/update", { _id: seriesId, title: "New" }],
    ["PATCH", "/series/updatePrice", { seriesId, price: 5 }],
    ["DELETE", "/series/delete", { seriesId }],
  ];
  for (const [method, path, body] of writes) {
    saved = 0;
    assert.equal((await call(method, path, null, body)).status, 401, `${path} anonymous`);
    assert.equal((await call(method, path, other, body)).status, 403, `${path} other member`);
    assert.equal(saved, 0, `${path} saved nothing`);
    assert.equal((await call(method, path, member, body)).status, 200, `${path} owner`);
    assert.equal((await call(method, path, admin, body)).status, 200, `${path} admin`);
    assert.equal(saved, 2);
  }
  assert.equal((await call("DELETE", "/series/delete", member, { seriesId: "bad" })).status, 400);
  found = false;
  assert.equal((await call("DELETE", "/series/delete", member, { seriesId })).status, 404);
});

test("Publishing cannot add a post to someone else's series", async () => {
  const seriesId = String(id());
  const postId = String(id());
  let author = other;
  let linked = false;
  let published = 0;
  postService.getPostById = async () => ({ _id: postId, author: author._id });
  postReviewService.submit = async () => (published++, {});
  Series.exists = async () => (linked ? { _id: seriesId } : null);
  Series.findById = async () => ({ _id: seriesId, user: member._id });
  const publish = async (user, series) =>
    (await call("POST", "/post/public", user, { publicInfo: { postId, series } })).status;

  assert.equal(await publish(other, seriesId), 403);
  assert.equal(await publish(other, "bad"), 400);
  assert.equal(published, 0, "a refused post is not sent for review");
  assert.equal(await publish(other, ""), 200, "no series chosen");
  linked = true;
  assert.equal(await publish(other, seriesId), 200, "already in the series");
  linked = false;
  assert.equal(await publish(admin, seriesId), 200);
  author = member;
  assert.equal(await publish(member, seriesId), 200, "series owner");
});

test("Shop categories and products can be created", async () => {
  const inserted = [];
  for (const Model of [ShopCategory, ShopProduct]) {
    Model.collection.insertOne = async (doc) => (inserted.push(doc), { acknowledged: true });
  }
  const category = { _id: id() };
  ShopCategory.findOne = async (filter) => (filter._id ? category : null);
  ShopProduct.findOne = async () => null;
  ShopProduct.findById = () => ({ populate: async () => inserted.at(-1) });

  const madeCategory = await call("POST", "/shop/categories", admin, { name: "Graphics Cards" });
  assert.equal(madeCategory.status, 201, JSON.stringify(madeCategory.body));
  assert.equal(inserted[0].slug, "graphics-cards");
  const product = { name: "RTX Card", sku: "rtx-1", category: String(category._id), sellingPrice: 1000, stockQuantity: 2 };
  const madeProduct = await call("POST", "/shop/products", admin, product);
  assert.equal(madeProduct.status, 201, JSON.stringify(madeProduct.body));
  assert.equal(inserted[1].sku, "RTX-1");

  const overReserved = new ShopProduct({ ...product, slug: "x", stockQuantity: 1, reservedQuantity: 2 });
  await assert.rejects(overReserved.validate(), /Reserved quantity cannot exceed/);
});

(async () => {
  const app = express();
  app.use(express.json());
  for (const name of ["Course", "Post", "Payment", "Series", "ShopCategory", "ShopProduct"]) {
    app.use("/", new controllers[`${name}Controller`]()._router);
  }
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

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
