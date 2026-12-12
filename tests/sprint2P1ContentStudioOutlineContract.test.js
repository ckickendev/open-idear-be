/**
 * =============================================================================
 *  SPRINT 2 P1 REMEDIATION BACKEND TEST SUITE (S2-INT-03 & S2-INT-04 BACKEND)
 *  tests/sprint2P1ContentStudioOutlineContract.test.js
 *
 *  Runnable offline with mocked AI provider (zero live Gemini API calls):
 *    node -r ts-node/register tests/sprint2P1ContentStudioOutlineContract.test.js
 *
 *  Verifies:
 *    1. Valid `targetAudience: string[]` accepted on POST /ai/v1/content-studio/outline
 *       and POST /api/ai/content-studio/outline (HTTP 200).
 *    2. Multiple target audiences trimmed & preserved in order through OutlineGeneratorService
 *       and PromptRegistry (`content-studio-outline` v1).
 *    3. Empty array `targetAudience: []` rejected with HTTP 400.
 *    4. String / number / object / null instead of array rejected with HTTP 400 (no silent coercion).
 *    5. Array containing empty, whitespace-only, or non-string entries rejected with HTTP 400.
 *    6. Oversized array (>20 items), oversized entries (>200 chars), and invalid ContentBrief
 *       fields (`tone`, `length`, `category`, `objective`) rejected with HTTP 400.
 *    7. AuthMiddleware (401/403), per-user rate limit (`aiContentStudioLimiter` 429 + Retry-After),
 *       ConcurrencyLimitError (429, no direct fallback), BrandVoice propagation, and secret redaction intact.
 *    8. PostService.getPublicPostById & getPostBySlug overlay `translation.markdown` for S2-INT-04
 *       legacy Markdown fallback while preserving P0 private field stripping.
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const ORIGINAL_SECRET_KEY = process.env.SECRET_KEY;
process.env.SECRET_KEY = "sprint2-p1-ephemeral-unit-test-jwt-secret";

const { User, Post, PostTranslation, BrandVoice } = require("../models");
const AIController = require("../controllers/ai.controller");
const { providerRegistry } = require("../ai/provider");
const {
  defaultRateLimitStore,
  AI_WORKLOAD_LIMITS,
} = require("../middlewares/aiRateLimit.middleware");
const {
  aiConcurrencyLimiter,
  ConcurrencyLimitError,
} = require("../ai/execution");
const { postService } = require("../services");
const { aiUsageService } = require("../ai/usage/service/aiUsage.service");

function oid(hexSuffix) {
  return new mongoose.Types.ObjectId(hexSuffix.padStart(24, "0").slice(0, 24));
}

async function runTests() {
  console.log("\n=========================================================================");
  console.log("  SPRINT 2 P1 REMEDIATION SUITE — CONTENT BRIEF & OUTLINE CONTRACT");
  console.log("=========================================================================\n");

  let passed = 0;
  let failed = 0;

  const userAId = oid("a101");
  const rateLimitUserId = oid("a202");
  const deactivatedUserId = oid("a303");
  const brandVoiceId = oid("b404");

  const usersByEmail = new Map([
    [
      "author@openidear.test",
      {
        _id: userAId,
        email: "author@openidear.test",
        username: "author_a",
        role: 0,
        activate: true,
      },
    ],
    [
      "ratelimit@openidear.test",
      {
        _id: rateLimitUserId,
        email: "ratelimit@openidear.test",
        username: "rl_user",
        role: 0,
        activate: true,
      },
    ],
    [
      "locked@openidear.test",
      {
        _id: deactivatedUserId,
        email: "locked@openidear.test",
        username: "locked_user",
        role: 0,
        activate: false,
      },
    ],
  ]);

  // Save & restore patched methods
  const originals = [];
  function patch(target, key, impl) {
    originals.push([target, key, target[key]]);
    target[key] = impl;
  }

  patch(User, "findOne", (filter) => ({
    select: async () => usersByEmail.get(filter?.email) || null,
  }));

  patch(aiUsageService, "recordUsage", async (dto) => dto);

  patch(BrandVoice, "findById", (id) => ({
    lean: async () =>
      String(id) === String(brandVoiceId)
        ? {
            _id: brandVoiceId,
            user: userAId,
            name: "Systems Engineering Voice",
            tone: "rigorous and concise",
            codeStyle: "production-grade TypeScript",
            emoji: "none",
          }
        : null,
  }));

  let capturedProviderMessages = [];
  let providerCallCount = 0;
  let mockProviderBehavior = null;

  let previousDefaultProvider = null;
  try {
    previousDefaultProvider = providerRegistry.getDefault();
  } catch {
    previousDefaultProvider = null;
  }

  const mockOutlinePayload = {
    title: "Zero-Downtime PostgreSQL Schema Migrations at Scale",
    introduction: "How engineering teams evolve high-throughput relational schemas safely.",
    sections: [
      {
        id: "sec-1",
        heading: "Lock Acquisition & Expand-Contract Fundamentals",
        purpose: "Explain ACCESS EXCLUSIVE lock queues and safe phased rollouts.",
        keyPoints: [
          "lock_timeout and statement_timeout guardrails",
          "Concurrent index creation pitfalls",
          "Dual-write backfill verification",
        ],
      },
    ],
    conclusion: "Ship small, reversible schema steps with automated lock budgets.",
    faq: [
      {
        question: "Why can a fast ALTER TABLE still stall traffic?",
        answerDirection: "Waiting behind a long transaction blocks subsequent SELECTs in the lock queue.",
      },
    ],
  };

  providerRegistry.register(
    {
      id: "mock-p1-outline-provider",
      async generate(messages) {
        providerCallCount++;
        capturedProviderMessages.push(messages);
        if (mockProviderBehavior) {
          return await mockProviderBehavior(messages);
        }
        return {
          text: JSON.stringify(mockOutlinePayload),
          usage: { inputTokens: 120, outputTokens: 220, totalTokens: 340 },
        };
      },
      async generateJSON(messages) {
        providerCallCount++;
        capturedProviderMessages.push(messages);
        if (mockProviderBehavior) {
          return await mockProviderBehavior(messages);
        }
        return {
          data: mockOutlinePayload,
          usage: { inputTokens: 120, outputTokens: 220, totalTokens: 340 },
        };
      },
      async *stream() {
        return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      },
    },
    true
  );

  defaultRateLimitStore.reset();

  const app = express();
  app.use(express.json());
  app.use("/", new AIController()._router);

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  const port = server.address().port;

  function makeToken(email) {
    const u = usersByEmail.get(email);
    return jwt.sign(
      { email, _id: u._id.toString() },
      process.env.SECRET_KEY,
      { algorithm: "HS256", expiresIn: "1h" }
    );
  }

  const validToken = makeToken("author@openidear.test");
  const rateLimitToken = makeToken("ratelimit@openidear.test");
  const deactivatedToken = makeToken("locked@openidear.test");

  function postJson(path, body, { token = validToken } = {}) {
    return new Promise((resolve, reject) => {
      const rawPayload = JSON.stringify(body);
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(rawPayload),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            let parsed = null;
            try {
              parsed = raw ? JSON.parse(raw) : null;
            } catch {
              parsed = { raw };
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: parsed,
            });
          });
        }
      );
      req.on("error", reject);
      req.write(rawPayload);
      req.end();
    });
  }

  // Exact frontend Step 3 `GenerateOutlineRequest` shape produced by `useContentStudio.ts`
  const canonicalFrontendIdea = {
    id: "idea_pg_1",
    title: "Zero-Downtime PostgreSQL Schema Migrations",
    hook: "Avoid lock-queue cascades on multi-terabyte tables",
    contentType: "guide",
    category: "Database Engineering",
    targetAudience: "Backend Engineers",
    difficulty: "advanced",
    searchIntent: "informational",
    keywords: ["postgresql", "migrations", "zero-downtime"],
  };

  const canonicalFrontendBrief = {
    targetAudience: ["Backend Engineers"],
    tone: "Technical",
    length: "Long — 2,500–3,500 words",
    category: "Database Engineering",
    objective: "Solve a technical problem",
  };

  async function test(name, fn) {
    defaultRateLimitStore.reset();
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(`    ${err.message}`);
      failed++;
    }
  }

  try {
    // 1. Valid frontend Step 3 payload accepted on both primary and alias routes
    await test("1. Valid targetAudience: string[] Step 3 payload succeeds (200) on /ai/v1/content-studio/outline and /api/ai/content-studio/outline", async () => {
      providerCallCount = 0;
      capturedProviderMessages = [];

      const resPrimary = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: canonicalFrontendBrief,
        language: "en",
      });

      assert.strictEqual(resPrimary.status, 200, `Expected 200, got ${resPrimary.status}: ${JSON.stringify(resPrimary.body)}`);
      assert.strictEqual(resPrimary.body.status, "success");
      assert.strictEqual(resPrimary.body.outline.title, mockOutlinePayload.title);
      assert.strictEqual(providerCallCount, 1);

      const resAlias = await postJson("/api/ai/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: canonicalFrontendBrief,
        language: "vi",
      });

      assert.strictEqual(resAlias.status, 200);
      assert.strictEqual(resAlias.body.status, "success");
      assert.strictEqual(providerCallCount, 2);
    });

    // 2. Multiple target audiences trimmed & preserved end-to-end into PromptRegistry
    await test("2. Multiple targetAudience entries are trimmed, preserved in order, and injected into PromptRegistry outline prompt", async () => {
      capturedProviderMessages = [];

      const res = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: {
          ...canonicalFrontendBrief,
          targetAudience: [
            "  Backend Engineers  ",
            "Database Reliability Engineers",
            "System Architects ",
          ],
        },
        language: "en",
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(capturedProviderMessages.length, 1);

      const combinedPrompt = capturedProviderMessages[0]
        .map((m) => m.content)
        .join("\n");

      assert.ok(
        combinedPrompt.includes(
          "Backend Engineers, Database Reliability Engineers, System Architects"
        ),
        "All trimmed target audiences must reach the rendered content-studio-outline prompt in order"
      );
      assert.ok(
        !combinedPrompt.includes("  Backend Engineers  "),
        "Leading/trailing whitespace must be trimmed before prompt rendering"
      );
    });

    // 3. Empty array rejected
    await test("3. Empty targetAudience: [] is rejected with HTTP 400 and never invokes provider", async () => {
      providerCallCount = 0;

      const res = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: {
          ...canonicalFrontendBrief,
          targetAudience: [],
        },
      });

      assert.strictEqual(res.status, 400);
      assert.ok(
        res.body.error.includes("contentBrief.targetAudience"),
        `Expected targetAudience validation message, got: ${res.body.error}`
      );
      assert.strictEqual(providerCallCount, 0);
    });

    // 4. String (and non-array types) instead of array rejected
    await test("4. String, object, number, or null targetAudience is rejected with HTTP 400 without silent coercion", async () => {
      providerCallCount = 0;

      for (const invalidAudience of [
        "Backend Engineers",
        "",
        null,
        12345,
        { audience: "Backend Engineers" },
        true,
      ]) {
        const res = await postJson("/ai/v1/content-studio/outline", {
          idea: canonicalFrontendIdea,
          contentBrief: {
            ...canonicalFrontendBrief,
            targetAudience: invalidAudience,
          },
        });
        assert.strictEqual(
          res.status,
          400,
          `Expected 400 for non-array targetAudience=${JSON.stringify(invalidAudience)}, got ${res.status}`
        );
      }

      assert.strictEqual(providerCallCount, 0, "Provider must never be called on invalid payload types");
    });

    // 5. Array containing empty, whitespace, or non-string entries rejected
    await test("5. targetAudience array containing empty, whitespace-only, or non-string entries is rejected with HTTP 400", async () => {
      providerCallCount = 0;

      for (const badArray of [
        [""],
        ["   "],
        ["Backend Engineers", ""],
        ["Backend Engineers", "   \t\n  "],
        ["Backend Engineers", 42],
        ["Backend Engineers", null],
        ["Backend Engineers", { name: "SRE" }],
        ["Backend Engineers", ["Nested"]],
      ]) {
        const res = await postJson("/ai/v1/content-studio/outline", {
          idea: canonicalFrontendIdea,
          contentBrief: {
            ...canonicalFrontendBrief,
            targetAudience: badArray,
          },
        });
        assert.strictEqual(
          res.status,
          400,
          `Expected 400 for malformed targetAudience=${JSON.stringify(badArray)}, got ${res.status}`
        );
      }

      assert.strictEqual(providerCallCount, 0);
    });

    // 6. Oversized array / entries & malformed sibling ContentBrief fields rejected
    await test("6. Oversized targetAudience array (>20) or entry (>200 chars) and invalid ContentBrief sibling fields return HTTP 400", async () => {
      providerCallCount = 0;

      const tooManyAudiences = Array.from({ length: 21 }, (_, i) => `Audience ${i + 1}`);
      const resTooMany = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: { ...canonicalFrontendBrief, targetAudience: tooManyAudiences },
      });
      assert.strictEqual(resTooMany.status, 400);

      const resTooLongEntry = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: { ...canonicalFrontendBrief, targetAudience: ["A".repeat(201)] },
      });
      assert.strictEqual(resTooLongEntry.status, 400);

      // Invalid sibling ContentBrief fields (tone, length, category, objective) return 400 (never 500 Zod crash)
      for (const badSiblingPatch of [
        { tone: 123 },
        { tone: "   " },
        { length: {} },
        { category: "" },
        { objective: "X".repeat(501) },
      ]) {
        const resBadSibling = await postJson("/ai/v1/content-studio/outline", {
          idea: canonicalFrontendIdea,
          contentBrief: { ...canonicalFrontendBrief, ...badSiblingPatch },
        });
        assert.strictEqual(
          resBadSibling.status,
          400,
          `Expected 400 for invalid sibling brief field ${JSON.stringify(badSiblingPatch)}, got ${resBadSibling.status}`
        );
      }

      assert.strictEqual(providerCallCount, 0);
    });

    // 7. Auth, rate-limit, concurrency governance, BrandVoice, and error redaction preserved
    await test("7. Preserves AuthMiddleware (401/403), aiContentStudioLimiter (429), ConcurrencyLimitError (429), BrandVoice, and secret redaction", async () => {
      // Missing token -> 401
      const noAuthRes = await postJson(
        "/ai/v1/content-studio/outline",
        { idea: canonicalFrontendIdea, contentBrief: canonicalFrontendBrief },
        { token: null }
      );
      assert.strictEqual(noAuthRes.status, 401);

      // Deactivated user -> 403
      const lockedRes = await postJson(
        "/ai/v1/content-studio/outline",
        { idea: canonicalFrontendIdea, contentBrief: canonicalFrontendBrief },
        { token: deactivatedToken }
      );
      assert.strictEqual(lockedRes.status, 403);

      // Explicit BrandVoice ID reaches prompt instructions
      capturedProviderMessages = [];
      const bvRes = await postJson("/ai/v1/content-studio/outline", {
        idea: canonicalFrontendIdea,
        contentBrief: canonicalFrontendBrief,
        brandVoiceId: brandVoiceId.toString(),
      });
      assert.strictEqual(bvRes.status, 200);
      const bvPrompt = capturedProviderMessages[0].map((m) => m.content).join("\n");
      assert.ok(
        bvPrompt.includes("Writing Tone: rigorous and concise") &&
          bvPrompt.includes("Code Snippet Preference: production-grade TypeScript"),
        "Explicitly selected BrandVoice instructions must be injected into the outline prompt"
      );

      // ConcurrencyLimitError surfaces 429 + Retry-After (no direct fallback or mock boilerplate)
      mockProviderBehavior = async () => {
        throw new ConcurrencyLimitError("Busy workload", "user", 7);
      };
      try {
        const concRes = await postJson("/ai/v1/content-studio/outline", {
          idea: canonicalFrontendIdea,
          contentBrief: canonicalFrontendBrief,
        });
        assert.strictEqual(concRes.status, 429);
        assert.strictEqual(concRes.headers["retry-after"], "7");
      } finally {
        mockProviderBehavior = null;
      }

      // Secret redaction on unexpected provider failure (no mock boilerplate returned)
      mockProviderBehavior = async () => {
        throw new Error("Upstream failure with key AIzaSySecretKey12345678901234567890");
      };
      try {
        const errRes = await postJson("/ai/v1/content-studio/outline", {
          idea: canonicalFrontendIdea,
          contentBrief: canonicalFrontendBrief,
        });
        assert.strictEqual(errRes.status, 500);
        assert.ok(!JSON.stringify(errRes.body).includes("AIzaSySecretKey"));
        assert.strictEqual(errRes.body.outline, undefined, "Must not return fabricated outline on provider error");
      } finally {
        mockProviderBehavior = null;
      }

      // Per-user rate limit across /ai/v1/content-studio/outline and /api/ai/content-studio/outline (shared quota)
      defaultRateLimitStore.reset();
      const maxAllowed = AI_WORKLOAD_LIMITS.ai_content_studio.max;
      let lastRlRes = null;
      for (let i = 0; i < maxAllowed + 1; i++) {
        const route =
          i % 2 === 0 ? "/ai/v1/content-studio/outline" : "/api/ai/content-studio/outline";
        lastRlRes = await postJson(
          route,
          { idea: canonicalFrontendIdea, contentBrief: canonicalFrontendBrief },
          { token: rateLimitToken }
        );
      }
      assert.strictEqual(
        lastRlRes.status,
        429,
        `Request #${maxAllowed + 1} within window across outline aliases must hit 429 rate limit`
      );
      assert.ok(Number(lastRlRes.headers["retry-after"]) > 0);
    });

    // 8. Backend S2-INT-04 support: public post lookups propagate translation.markdown while keeping P0 redaction
    await test("8. PostService.getPublicPostById & getPostBySlug overlay translation.markdown for legacy Markdown posts while stripping aiContext & email", async () => {
      const legacyMdPostId = oid("d909");
      const fakePostDoc = {
        _id: legacyMdPostId,
        title: "Parent Title",
        slug: "legacy-md-article",
        content: "",
        markdown: "",
        published: true,
        del_flag: 0,
        defaultLocale: "vi",
        author: {
          _id: userAId,
          username: "author_a",
          name: "Author A",
          email: "private@secret.internal",
        },
        aiContext: { plannerOutput: { topic: "PRIVATE" } },
      };

      const fakeViTranslation = {
        _id: oid("e910"),
        postId: legacyMdPostId,
        locale: "vi",
        title: "Bài Viết Markdown Cũ",
        slug: "bai-viet-markdown-cu",
        description: "Mô tả",
        content: "",
        markdown: "## Phần Một\n\nNội dung **Markdown** kế thừa.",
        text: "Phần Một Nội dung Markdown kế thừa.",
        contentVersion: "html-v1",
        blocks: [],
        published: true,
        readtime: 2,
        aiContext: { generation: { secret: "PRIVATE" } },
      };

      const chainSingle = (val) => {
        const q = {
          populate: () => q,
          lean: async () => val,
          then: (res, rej) => Promise.resolve(val).then(res, rej),
        };
        return q;
      };

      const origPostFindOne = Post.findOne;
      const origTransFind = PostTranslation.find;
      const origTransFindOne = PostTranslation.findOne;
      try {
        Post.findOne = () => chainSingle({ ...fakePostDoc, toObject: () => ({ ...fakePostDoc }) });
        PostTranslation.find = () => ({ lean: async () => [fakeViTranslation] });
        PostTranslation.findOne = () => ({ lean: async () => fakeViTranslation });

        const byId = await postService.getPublicPostById(legacyMdPostId.toString(), "vi");
        assert.strictEqual(byId.markdown, "## Phần Một\n\nNội dung **Markdown** kế thừa.");
        assert.strictEqual(byId.aiContext, undefined);
        assert.strictEqual(byId.author.email, undefined);

        const bySlug = await postService.getPostBySlug("bai-viet-markdown-cu", "vi");
        assert.strictEqual(bySlug.markdown, "## Phần Một\n\nNội dung **Markdown** kế thừa.");
        assert.strictEqual(bySlug.aiContext, undefined);
        assert.strictEqual(bySlug.author.email, undefined);
      } finally {
        Post.findOne = origPostFindOne;
        PostTranslation.find = origTransFind;
        PostTranslation.findOne = origTransFindOne;
      }
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    defaultRateLimitStore.reset();
    aiConcurrencyLimiter.resetForTests?.();
    if (previousDefaultProvider) {
      providerRegistry.register(previousDefaultProvider, true);
    }
    while (originals.length > 0) {
      const [target, key, orig] = originals.pop();
      target[key] = orig;
    }
    if (ORIGINAL_SECRET_KEY === undefined) {
      delete process.env.SECRET_KEY;
    } else {
      process.env.SECRET_KEY = ORIGINAL_SECRET_KEY;
    }
  }

  console.log("\n=========================================================================");
  console.log(`  SPRINT 2 P1 BACKEND SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Fatal error in sprint2P1ContentStudioOutlineContract.test.js:", err);
  process.exit(1);
});
