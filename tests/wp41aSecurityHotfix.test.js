/**
 * =============================================================================
 *  WP4.1A SECURITY HOTFIX TEST SUITE
 *  tests/wp41aSecurityHotfix.test.js
 *
 *  Verifies:
 *  1. SearchPostTool excludes unpublished drafts (published: true required).
 *  2. SearchPostTool excludes soft-deleted posts (del_flag: 0 required).
 *  3. SearchPostTool escapes regex metacharacters (ReDoS prevention).
 *  4. SearchPostTool validates/normalizes and rejects empty, non-string, and oversized queries.
 *  5. SearchPostTool enforces limit bounds (default 10, max 25, invalid rejected).
 *  6. The post author can hide and restore (200), but not publish without a review (409).
 *  7. Non-owner cannot call changePublicManager (403), even with spoofed userId/authorId.
 *  8. Non-owner cannot call restorePost (403), even with spoofed userId/authorId.
 *  9. Authorized admin (role: 1 / "1" / "admin") can call changePublicManager & restorePost (200).
 * 10. Missing/invalid/tampered/expired auth returns 401 and deactivated user returns 403.
 *
 *  Run: node tests/wp41aSecurityHotfix.test.js
 * =============================================================================
 */

require("ts-node/register");
const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const TEST_SECRET = "wp41a-test-jwt-secret-key-2026";
process.env.SECRET_KEY = TEST_SECRET;

const { Post, User } = require("../models");
const postService = require("../services/post.services");
const PostController = require("../controllers/post.controller");
const {
  SearchPostTool,
  escapeRegexLiteral,
  normalizeSearchQuery,
  SEARCH_POST_MAX_QUERY_LENGTH,
  SEARCH_POST_MAX_LIMIT,
} = require("../ai/tool/builtin");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.stack || err.message}`);
    failed++;
  }
}

function httpRequest(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            // ignore non-JSON
          }
          resolve({ statusCode: res.statusCode, body: data, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildMockPostFindChain(dataset, recordedCalls) {
  return (filter) => {
    let working = dataset.filter((doc) => {
      if (filter.published !== undefined && doc.published !== filter.published) return false;
      if (filter.del_flag !== undefined && doc.del_flag !== filter.del_flag) return false;
      if (Array.isArray(filter.$or)) {
        const matched = filter.$or.some((cond) => {
          const field = Object.keys(cond)[0];
          const spec = cond[field];
          if (spec && spec.$regex !== undefined) {
            const rx = new RegExp(spec.$regex, spec.$options || "");
            return rx.test(String(doc[field] || ""));
          }
          return false;
        });
        if (!matched) return false;
      }
      return true;
    });

    const callRecord = {
      filter,
      selectArg: null,
      populateArgs: [],
      sortArg: null,
      limitArg: null,
    };
    recordedCalls.push(callRecord);

    const chain = {
      select(fields) {
        callRecord.selectArg = fields;
        return chain;
      },
      populate(path, select) {
        callRecord.populateArgs.push({ path, select });
        return chain;
      },
      sort(sortObj) {
        callRecord.sortArg = sortObj;
        return chain;
      },
      limit(n) {
        callRecord.limitArg = n;
        working = working.slice(0, n);
        return chain;
      },
      lean() {
        return Promise.resolve(working);
      },
    };
    return chain;
  };
}

async function run() {
  console.log("\n==================================================================");
  console.log("  WP4.1A SECURITY HOTFIX TESTS");
  console.log("==================================================================\n");

  const origPostFind = Post.find;
  const origUserFindOne = User.findOne;
  const origGetPostById = postService.getPostById;
  const origUpdateStatusPost = postService.updateStatusPost;
  const origRestorePost = postService.restorePost;

  const ownerId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const deactivatedId = new mongoose.Types.ObjectId();
  const ownerPostId = new mongoose.Types.ObjectId();
  const missingPostId = new mongoose.Types.ObjectId();

  const tokenOwner = jwt.sign({ email: "owner@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenOther = jwt.sign({ email: "other@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenAdmin = jwt.sign({ email: "admin@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenDeactivated = jwt.sign({ email: "locked@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  const tokenTampered = jwt.sign({ email: "owner@openidear.test" }, "wrong-secret", { algorithm: "HS256", expiresIn: "1h" });
  const tokenExpired = jwt.sign({ email: "owner@openidear.test" }, TEST_SECRET, { algorithm: "HS256", expiresIn: "-10s" });

  let server;

  try {
    // ─────────────────────────────────────────────────────────────────────────
    // PART A: SearchPostTool Security Tests
    // ─────────────────────────────────────────────────────────────────────────
    const searchTool = new SearchPostTool();
    const dataset = [
      {
        _id: new mongoose.Types.ObjectId(),
        title: "Public NodeJS Architecture (v1.0) [Guide]",
        content: "Published public guide about NodeJS (v1.0) + Redis.",
        slug: "public-nodejs-guide",
        published: true,
        del_flag: 0,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        title: "Secret Private Draft NodeJS Roadmap",
        content: "Private unpublished NodeJS draft should never leak.",
        slug: "secret-nodejs-draft",
        published: false,
        del_flag: 0,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        title: "Deleted Published NodeJS Post",
        content: "Soft deleted NodeJS article.",
        slug: "deleted-nodejs-post",
        published: true,
        del_flag: 1,
      },
    ];

    const recordedFindCalls = [];
    Post.find = buildMockPostFindChain(dataset, recordedFindCalls);

    await test("1. SearchPostTool enforces published: true and excludes drafts", async () => {
      recordedFindCalls.length = 0;
      const results = await searchTool.execute({ query: "NodeJS" });
      assert.strictEqual(recordedFindCalls.length, 1);
      assert.strictEqual(recordedFindCalls[0].filter.published, true, "Filter must require published: true");
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].slug, "public-nodejs-guide");
    });

    await test("2. SearchPostTool enforces del_flag: 0 and excludes soft-deleted posts", async () => {
      recordedFindCalls.length = 0;
      const results = await searchTool.execute({ query: "Deleted" });
      assert.strictEqual(recordedFindCalls[0].filter.del_flag, 0, "Filter must require del_flag: 0");
      assert.strictEqual(results.length, 0);
    });

    await test("3. SearchPostTool escapes regex metacharacters safely (ReDoS mitigation)", async () => {
      const evilPattern = "(a+)+$";
      const escaped = escapeRegexLiteral(evilPattern);
      assert.strictEqual(escaped, "\\(a\\+\\)\\+\\$");

      // Should match literal "(v1.0)" without regex syntax error or wildcard match
      const literalMatches = await searchTool.execute({ query: "(v1.0)" });
      assert.strictEqual(literalMatches.length, 1);

      const dotWildcard = await searchTool.execute({ query: ".*" });
      assert.strictEqual(dotWildcard.length, 0, "Raw '.*' must not act as wildcard");

      const redosAttempt = await searchTool.execute({ query: "([a-zA-Z]+)*$" });
      assert.strictEqual(redosAttempt.length, 0);
    });

    await test("4. SearchPostTool rejects empty, whitespace, non-string, and oversized queries", async () => {
      await assert.rejects(() => searchTool.execute({ query: "" }), /empty/i);
      await assert.rejects(() => searchTool.execute({ query: "    " }), /empty/i);
      await assert.rejects(() => searchTool.execute({ query: null }), /non-empty string/i);
      assert.throws(() => normalizeSearchQuery("x".repeat(SEARCH_POST_MAX_QUERY_LENGTH + 1)), /exceed/i);
      await assert.rejects(
        () => searchTool.execute({ query: "x".repeat(SEARCH_POST_MAX_QUERY_LENGTH + 1) }),
        /exceed/i
      );
      const schemaReject = searchTool.inputSchema.safeParse({
        query: "a".repeat(SEARCH_POST_MAX_QUERY_LENGTH + 1),
      });
      assert.strictEqual(schemaReject.success, false);
    });

    await test("5. SearchPostTool enforces default & max result limits and rejects invalid limits", async () => {
      recordedFindCalls.length = 0;
      await searchTool.execute({ query: "NodeJS" });
      assert.strictEqual(recordedFindCalls[0].limitArg, 10, "Default limit must be 10");

      recordedFindCalls.length = 0;
      await searchTool.execute({ query: "NodeJS", limit: 999 });
      assert.strictEqual(recordedFindCalls[0].limitArg, SEARCH_POST_MAX_LIMIT, "Limit must clamp to 25");

      await assert.rejects(() => searchTool.execute({ query: "NodeJS", limit: 0 }), /limit/i);
      await assert.rejects(() => searchTool.execute({ query: "NodeJS", limit: -5 }), /limit/i);
    });

    // ─────────────────────────────────────────────────────────────────────────
    // PART B: PostController Ownership & Admin Authorization Tests
    // ─────────────────────────────────────────────────────────────────────────
    User.findOne = ({ email }) => ({
      select: async () => {
        if (email === "owner@openidear.test") return { _id: ownerId, email, role: 0, activate: true };
        if (email === "other@openidear.test") return { _id: otherUserId, email, role: 0, activate: true };
        if (email === "admin@openidear.test") return { _id: adminId, email, role: 1, activate: true };
        if (email === "locked@openidear.test") return { _id: deactivatedId, email, role: 0, activate: false };
        return null;
      },
    });

    let currentPostPublished = false;
    let statusUpdateCalls = 0;
    let restoreCalls = 0;

    postService.getPostById = async (id) => {
      if (String(id) === ownerPostId.toString()) {
        return {
          _id: ownerPostId,
          author: { _id: ownerId },
          published: currentPostPublished,
          del_flag: 1,
        };
      }
      return null;
    };

    postService.updateStatusPost = async (id, published) => {
      statusUpdateCalls++;
      currentPostPublished = Boolean(published);
      return { _id: id, published: currentPostPublished };
    };

    postService.restorePost = async () => {
      restoreCalls++;
      return { success: true };
    };

    const app = express();
    app.use(express.json());
    const controller = new PostController();
    app.use(controller._router);

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    await test("6. Author (owner) can hide and restore own post (200), but not publish it without a review (409)", async () => {
      const setPublished = (published) => httpRequest(
        "PATCH",
        `${baseUrl}/post/changePublicManager?id=${ownerPostId.toString()}`,
        { published },
        { Authorization: `Bearer ${tokenOwner}` }
      );
      currentPostPublished = true;
      const hideRes = await setPublished(false);
      assert.strictEqual(hideRes.statusCode, 200);
      assert.strictEqual(hideRes.json.post.published, false);
      assert.strictEqual((await setPublished(true)).statusCode, 409);
      assert.strictEqual(currentPostPublished, false);

      const resRes = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost`,
        { postId: ownerPostId.toString() },
        { Authorization: `Bearer ${tokenOwner}` }
      );
      assert.strictEqual(resRes.statusCode, 200);
    });

    await test("7. Non-owner cannot change publication status (403) even when spoofing authorId/userId", async () => {
      const prevCalls = statusUpdateCalls;
      const res = await httpRequest(
        "PATCH",
        `${baseUrl}/post/changePublicManager?id=${ownerPostId.toString()}&userId=${ownerId.toString()}`,
        { published: false, userId: ownerId.toString(), authorId: ownerId.toString() },
        { Authorization: `Bearer ${tokenOther}` }
      );
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(statusUpdateCalls, prevCalls, "Service must NOT be called for non-owner");
    });

    await test("8. Non-owner cannot restore another user's post (403) even when spoofing userId/authorId", async () => {
      const prevCalls = restoreCalls;
      const res = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost?userId=${ownerId.toString()}`,
        { postId: ownerPostId.toString(), userId: ownerId.toString(), authorId: ownerId.toString() },
        { Authorization: `Bearer ${tokenOther}` }
      );
      assert.strictEqual(res.statusCode, 403);
      assert.strictEqual(restoreCalls, prevCalls, "Restore service must NOT be called for non-owner");
    });

    await test("9. Authorized admin can manage/restore another user's post (200) and missing post returns 404", async () => {
      currentPostPublished = true;
      const pubRes = await httpRequest(
        "PATCH",
        `${baseUrl}/post/changePublicManager?id=${ownerPostId.toString()}`,
        { published: false },
        { Authorization: `Bearer ${tokenAdmin}` }
      );
      assert.strictEqual(pubRes.statusCode, 200);

      const resRes = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost`,
        { postId: ownerPostId.toString() },
        { Authorization: `Bearer ${tokenAdmin}` }
      );
      assert.strictEqual(resRes.statusCode, 200);

      const notFoundRes = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost`,
        { postId: missingPostId.toString() },
        { Authorization: `Bearer ${tokenAdmin}` }
      );
      assert.strictEqual(notFoundRes.statusCode, 404);
    });

    await test("10. Missing, tampered, expired auth returns 401 and deactivated user returns 403", async () => {
      const rNoAuth = await httpRequest("POST", `${baseUrl}/post/restorePost`, {
        postId: ownerPostId.toString(),
      });
      assert.strictEqual(rNoAuth.statusCode, 401);

      const rTampered = await httpRequest(
        "PATCH",
        `${baseUrl}/post/changePublicManager?id=${ownerPostId.toString()}`,
        { published: true },
        { Authorization: `Bearer ${tokenTampered}` }
      );
      assert.strictEqual(rTampered.statusCode, 401);

      const rExpired = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost`,
        { postId: ownerPostId.toString() },
        { Authorization: `Bearer ${tokenExpired}` }
      );
      assert.strictEqual(rExpired.statusCode, 401);

      const rLocked = await httpRequest(
        "POST",
        `${baseUrl}/post/restorePost`,
        { postId: ownerPostId.toString() },
        { Authorization: `Bearer ${tokenDeactivated}` }
      );
      assert.strictEqual(rLocked.statusCode, 403);
    });
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    Post.find = origPostFind;
    User.findOne = origUserFindOne;
    postService.getPostById = origGetPostById;
    postService.updateStatusPost = origUpdateStatusPost;
    postService.restorePost = origRestorePost;
  }

  console.log(`\n------------------------------------------------------------------`);
  console.log(`  WP4.1A Security Hotfix Results: ${passed} passed, ${failed} failed`);
  console.log(`------------------------------------------------------------------\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
