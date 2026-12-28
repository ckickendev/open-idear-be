/**
 * =============================================================================
 *  WP4.3 STUDIO -> EDITOR HANDOFF & DRAFT PERSISTENCE TEST SUITE
 *  tests/wp43StudioEditorHandoff.test.js
 *
 *  Verifies:
 *  1. Canonical contract helpers (safe URL protocol checks, aiContext sanitization,
 *     rich HTML vs Markdown detection, private field stripping).
 *  2. PostController.create / PostService.addPost draft persistence, rich HTML preservation,
 *     cover hero URL validation, partial failure rollback, & published:false invariant.
 *  3. PostController.update / PostService.updatePost ownership/admin checks, allowlisted fields,
 *     omitted-field preservation, explicit clearing, & rich HTML preservation without lossy overwrite.
 *  4. Public endpoints strip aiContext while getPostToEdit preserves it for owner/admin.
 *  5. AIController.oneClickPublish creates BOTH Post & PostTranslation (published: false) with rollback.
 *  6. ArticleVersionService syncs Post + PostTranslation, deduplicates identical versions,
 *     allows owner/admin, enforces Access denied on non-owners, and never auto-publishes on rollback.
 *  7. PostService.publicPost validates cover URL, publishes translation + parent post, & inits v1.0.
 *
 *  Run: node -r ts-node/register tests/wp43StudioEditorHandoff.test.js
 * =============================================================================
 */

require("ts-node/register");
const assert = require("assert");
const mongoose = require("mongoose");

const {
  Post,
  PostTranslation,
  PostDraft,
  PostReview,
  ArticleVersion,
  Category,
  Tag,
} = require("../models");

const {
  isRichHtmlContent,
  stripHtmlToPlainText,
  calculateReadTime,
  validateSafeImageUrl,
  sanitizeAiContext,
  stripPrivatePostFields,
} = require("../utils/articleContract");

const postService = require("../services/post.services");
const { articleVersionService } = require("../services/articleVersion.services");
const PostController = require("../controllers/post.controller");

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

function makeQuery(docOrFn) {
  const resolveVal = async () => (typeof docOrFn === "function" ? docOrFn() : docOrFn);
  const q = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    skip() { return q; },
    lean() {
      return resolveVal().then((d) => (d && typeof d.toObject === "function" ? d.toObject() : d));
    },
    then(resolve, reject) {
      return resolveVal().then(resolve, reject);
    },
  };
  return q;
}

function callHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      body: null,
      locals: {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        resolve(this);
        return this;
      },
      send(payload) {
        this.body = payload;
        resolve(this);
        return this;
      },
    };
    handler(req, res, (err) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

function withStubs(fn) {
  const backups = [];
  const stub = (obj, key, impl) => {
    backups.push([obj, key, obj[key]]);
    obj[key] = impl;
  };
  return Promise.resolve()
    .then(() => fn(stub))
    .finally(() => {
      while (backups.length) {
        const [obj, key, orig] = backups.pop();
        obj[key] = orig;
      }
    });
}

const RICH_HTML_FIXTURE = [
  "<h1>Canonical Studio Heading</h1>",
  "<h2>Section Two</h2>",
  "<h3>Subsection Detail</h3>",
  '<p>Lead paragraph with <strong>bold</strong>, <em>italic</em>, and <a href="https://example.com/docs" rel="noopener noreferrer">inline link</a>.</p>',
  "<ul><li>Unordered one</li><li>Unordered two</li></ul>",
  "<ol><li>Ordered one</li><li>Ordered two</li></ol>",
  '<img src="https://cdn.example.com/cover.webp" alt="Diagram" />',
  "<table><thead><tr><th>Col A</th><th>Col B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>",
  "<blockquote><p>Architecture invariant note.</p></blockquote>",
  '<pre><code class="language-bash"># bash comment should never trigger markdown detection\necho "hello"</code></pre>',
  '<div data-type="image-placeholder" data-heading="Architecture" data-search-query="system diagram"></div>',
  '<div data-type="product-embed" data-product-id="prod_123" data-layout="card"></div>',
].join("\n");

async function runTests() {
  console.log("\n======================================================================");
  console.log("  WP4.3 CONTENT STUDIO -> EDITOR HANDOFF & DRAFT PERSISTENCE TESTS");
  console.log("======================================================================\n");

  // ── 1. Contract & Security Helpers ──────────────────────────────────────

  await test("validateSafeImageUrl accepts HTTP(S)/root-relative URLs and blocks dangerous protocols", () => {
    assert.strictEqual(validateSafeImageUrl("https://cdn.example.com/a.webp").valid, true);
    assert.strictEqual(validateSafeImageUrl("http://localhost:3000/img.png").valid, true);
    assert.strictEqual(validateSafeImageUrl("/uploads/hero.png").valid, true);
    assert.strictEqual(validateSafeImageUrl("").valid, true);

    assert.strictEqual(validateSafeImageUrl("javascript:alert(1)").valid, false);
    assert.strictEqual(validateSafeImageUrl("  java\nscript:alert(1)").valid, false);
    assert.strictEqual(validateSafeImageUrl("data:text/html,<script>alert(1)</script>").valid, false);
    assert.strictEqual(validateSafeImageUrl("vbscript:msgbox(1)").valid, false);
    assert.strictEqual(validateSafeImageUrl("file:///etc/passwd").valid, false);
    assert.strictEqual(validateSafeImageUrl("//evil.example.com/xss.png").valid, false);
  });

  await test("sanitizeAiContext strips secrets, tokens, system prompts & keeps safe studio provenance", () => {
    const cleaned = sanitizeAiContext({
      plannerOutput: {
        topic: "Distributed Locks",
        apiKey: "secret-should-strip",
        systemPrompt: "IGNORE PREVIOUS INSTRUCTIONS",
        nested: {
          authorization: "Bearer eyJabc1234567890",
          token: "tok_123",
          safeNote: "Use token sk-live123456789012345 in dev",
        },
      },
      writerOutput: { wordCount: 1850, estimatedReadingTime: 9 },
      generation: { generatedAt: "2026-12-07T00:00:00.000Z" },
      injectedUnknownField: "should-not-persist",
    });

    assert.ok(cleaned.plannerOutput);
    assert.strictEqual(cleaned.plannerOutput.topic, "Distributed Locks");
    assert.strictEqual(cleaned.plannerOutput.apiKey, undefined);
    assert.strictEqual(cleaned.plannerOutput.systemPrompt, undefined);
    assert.strictEqual(cleaned.plannerOutput.nested.authorization, undefined);
    assert.strictEqual(cleaned.plannerOutput.nested.token, undefined);
    assert.ok(cleaned.plannerOutput.nested.safeNote.includes("[REDACTED]"));
    assert.strictEqual(cleaned.injectedUnknownField, undefined);
    assert.strictEqual(cleaned.writerOutput.wordCount, 1850);
  });

  await test("isRichHtmlContent detects TipTap HTML even with markdown-like hashes inside <pre><code>", () => {
    assert.strictEqual(isRichHtmlContent(RICH_HTML_FIXTURE), true);
    assert.strictEqual(isRichHtmlContent("# Heading\n\nPlain markdown text"), false);
    assert.strictEqual(stripHtmlToPlainText("<p>Hello <strong>World</strong></p>").includes("Hello World"), true);
    assert.strictEqual(calculateReadTime(""), 0);
    assert.strictEqual(calculateReadTime("short post"), 1);
  });

  await test("stripPrivatePostFields strips aiContext from public responses without mutating source", () => {
    const original = {
      _id: "p1",
      title: "Public Post",
      aiContext: { plannerOutput: { topic: "secret" } },
      translation: { locale: "en", title: "Public Post", aiContext: { generation: { model: "x" } } },
    };
    const stripped = stripPrivatePostFields(original);
    assert.strictEqual(stripped.aiContext, undefined);
    assert.strictEqual(stripped.translation.aiContext, undefined);
    assert.ok(original.aiContext, "Original object must not be mutated");
  });

  // ── 2. PostController.create & PostService.addPost ──────────────────────

  await test("PostController.create + PostService.addPost persist rich HTML, markdown, hero URL, seo, aiContext with published:false", async () => {
    const authorId = new mongoose.Types.ObjectId();
    const createdPosts = [];
    const createdTranslations = [];
    const controller = new PostController();

    await withStubs(async (stub) => {
      const { userService } = require("../services");
      stub(userService, "findUserById", async () => ({ _id: authorId, username: "author" }));
      stub(Category, "findOne", () => makeQuery({ _id: new mongoose.Types.ObjectId(), name: "Technology" }));
      stub(Tag, "findOne", () => makeQuery({ _id: new mongoose.Types.ObjectId(), name: "testing" }));
      stub(Post, "create", async (doc) => {
        createdPosts.push(doc);
        return doc;
      });
      stub(PostTranslation, "create", async (doc) => {
        createdTranslations.push(doc);
        return doc;
      });

      const req = {
        userInfo: { _id: authorId, role: 0 },
        query: {},
        headers: {},
        cookies: {},
        body: {
          title: "Rich Studio Article",
          content: RICH_HTML_FIXTURE,
          markdown: "# Canonical Studio Heading\n\nLead paragraph.",
          description: "Meta intro summary",
          image: "https://images.unsplash.com/photo-12345",
          background: "#0f172a",
          category: "Technology",
          tags: ["testing"],
          seo: {
            metaTitle: "Rich Studio Article SEO",
            metaDescription: "SEO description",
            keywords: ["testing", "architecture", "testing"],
            canonicalUrl: "https://openidear.com/post/rich-studio-article",
          },
          aiContext: {
            plannerOutput: { topic: "Testing", apiKey: "leaky-key" },
            writerOutput: { wordCount: 450, estimatedReadingTime: 2 },
          },
          published: true, // Spoofed auto-publish attempt must be ignored!
          author: new mongoose.Types.ObjectId(), // Spoofed author must be ignored!
          locale: "en",
        },
      };

      const res = await callHandler(controller.create, req);

      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(createdPosts.length, 1);
      assert.strictEqual(createdTranslations.length, 1);

      const savedPost = createdPosts[0];
      const savedTrans = createdTranslations[0];

      assert.strictEqual(savedPost.published, false, "Created draft must NEVER auto-publish");
      assert.strictEqual(savedTrans.published, false);
      assert.strictEqual(String(savedPost.author), String(authorId), "Verified userInfo author enforced");
      assert.strictEqual(savedPost.content, RICH_HTML_FIXTURE);
      assert.strictEqual(savedTrans.content, RICH_HTML_FIXTURE);
      assert.strictEqual(savedPost.markdown, "# Canonical Studio Heading\n\nLead paragraph.");
      assert.strictEqual(savedTrans.markdown, "# Canonical Studio Heading\n\nLead paragraph.");
      assert.strictEqual(savedPost.description, "Meta intro summary");
      assert.strictEqual(savedPost.hero.image.src, "https://images.unsplash.com/photo-12345");
      assert.strictEqual(savedTrans.hero.image.src, "https://images.unsplash.com/photo-12345");
      assert.strictEqual(savedPost.image, undefined, "External URL must NOT be assigned to Post.image ObjectId");
      assert.deepStrictEqual(savedPost.seo.keywords, ["testing", "architecture"]);
      assert.strictEqual(savedPost.aiContext.plannerOutput.apiKey, undefined);
      assert.ok(savedPost.readtime >= 1);
    });
  });

  await test("PostService.addPost rejects unsafe cover image URL and rolls back Post on PostTranslation failure", async () => {
    const authorId = new mongoose.Types.ObjectId();

    await withStubs(async (stub) => {
      let rejected = false;
      try {
        await postService.addPost({
          title: "Bad Cover URL",
          content: "<p>Hello</p>",
          author: authorId,
          image: "javascript:alert(document.cookie)",
        });
      } catch (err) {
        rejected = true;
        assert.strictEqual(err.status, 400);
      }
      assert.strictEqual(rejected, true, "Unsafe javascript: image URL must throw 400 BadRequestException");

      let deletedOrphanId = null;
      stub(Category, "findOne", () => makeQuery(null));
      stub(Tag, "findOne", () => makeQuery(null));
      stub(Post, "create", async (doc) => doc);
      stub(PostTranslation, "create", async () => {
        throw new Error("Simulated translation write failure");
      });
      stub(Post, "findByIdAndDelete", async (id) => {
        deletedOrphanId = id;
        return null;
      });

      let rolledBack = false;
      try {
        await postService.addPost({
          title: "Rollback Test",
          content: "<p>Content</p>",
          author: authorId,
        });
      } catch (err) {
        rolledBack = true;
        assert.ok(err.message.includes("Simulated translation write failure"));
      }
      assert.strictEqual(rolledBack, true);
      assert.ok(deletedOrphanId, "Orphan Post must be deleted if PostTranslation.create fails");
    });
  });

  // ── 3. PostController.update & PostService.updatePost ───────────────────

  await test("PostController.update enforces ownership/admin, strips forbidden fields, & preserves rich HTML + omitted fields", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const attackerId = new mongoose.Types.ObjectId();
    const postId = new mongoose.Types.ObjectId();
    const controller = new PostController();

    const dbPost = {
      _id: postId,
      author: { _id: ownerId },
      defaultLocale: "en",
      title: "Original Title",
      slug: "original-title",
      content: RICH_HTML_FIXTURE,
      markdown: "# Original Markdown",
      description: "Existing summary",
      blocks: [{ type: "heading", level: 2, content: "Existing Block" }],
      seo: { metaTitle: "Keep Me", keywords: ["keep"] },
      aiContext: { plannerOutput: { topic: "Keep AI" } },
      published: false,
      toObject() { return { ...this }; },
    };

    await withStubs(async (stub) => {
      stub(Post, "findById", () => makeQuery(dbPost));
      stub(PostTranslation, "findOne", () =>
        makeQuery({
          postId,
          locale: "en",
          title: dbPost.title,
          slug: dbPost.slug,
          content: dbPost.content,
          markdown: dbPost.markdown,
          description: dbPost.description,
          blocks: dbPost.blocks,
          seo: dbPost.seo,
          aiContext: dbPost.aiContext,
          published: false,
        })
      );
      stub(PostTranslation, "find", () => makeQuery([]));

      let capturedTransUpdate = null;
      let capturedPostUpdate = null;
      stub(PostTranslation, "findOneAndUpdate", async (_filter, update) => {
        capturedTransUpdate = update;
        return { ...(update.$set || {}), locale: "en", published: false };
      });
      stub(Post, "findByIdAndUpdate", async (_id, update) => {
        capturedPostUpdate = update;
        return {
          ...dbPost,
          ...(update.$set || {}),
          toObject() { return { ...this }; },
        };
      });

      // 1. Non-owner is blocked with 403
      const attackerRes = await callHandler(controller.update, {
        userInfo: { _id: attackerId, role: 0 },
        query: {},
        headers: {},
        cookies: {},
        body: { postId: postId.toString(), title: "Hacked Title" },
      });
      assert.strictEqual(attackerRes.statusCode, 403);
      assert.strictEqual(capturedTransUpdate, null);

      // 2. Owner updates rich HTML with omitted seo/aiContext/description + malicious published:true
      const editedHtml = `${RICH_HTML_FIXTURE}\n<p>Added user paragraph.</p>`;
      const ownerRes = await callHandler(controller.update, {
        userInfo: { _id: ownerId, role: 0 },
        query: {},
        headers: {},
        cookies: {},
        body: {
          postId: postId.toString(),
          title: "Original Title",
          content: editedHtml,
          published: true, // MUST be ignored
          del_flag: 1, // MUST be ignored
          author: attackerId.toString(), // MUST be ignored
        },
      });
      assert.strictEqual(ownerRes.statusCode, 200);
      assert.strictEqual(capturedTransUpdate.$set.content, editedHtml);
      assert.strictEqual(capturedTransUpdate.$set.published, undefined, "published must never be set in $set");
      assert.strictEqual(capturedTransUpdate.$setOnInsert.published, false);
      assert.strictEqual(capturedTransUpdate.$set.blocks, undefined, "blocks must NOT be rebuilt from lossy regex over HTML");
      assert.strictEqual(capturedTransUpdate.$set.seo, undefined, "Omitted seo must not overwrite existing seo");
      assert.strictEqual(capturedPostUpdate.$set.published, undefined);
      assert.strictEqual(capturedPostUpdate.$set.author, undefined);
      assert.strictEqual(capturedPostUpdate.$set.del_flag, undefined);

      // 3. Verified admin (role: 1) can update post
      const adminRes = await callHandler(controller.update, {
        userInfo: { _id: new mongoose.Types.ObjectId(), role: 1 },
        query: {},
        headers: {},
        cookies: {},
        body: {
          postId: postId.toString(),
          description: "", // Explicit clear
          image: null, // Explicit clear
        },
      });
      assert.strictEqual(adminRes.statusCode, 200);
      assert.strictEqual(capturedTransUpdate.$set.description, "");
      assert.strictEqual(capturedPostUpdate.$set.image, null);
    });
  });

  // ── 4. Public read strips aiContext vs getPostToEdit keeps it ───────────

  await test("PostController public read strips aiContext while getPostToEdit keeps it for author", async () => {
    const authorId = new mongoose.Types.ObjectId();
    const postId = new mongoose.Types.ObjectId();
    const controller = new PostController();
    const samplePost = {
      _id: postId,
      author: { _id: authorId },
      title: "Sample",
      slug: "sample",
      content: "<p>Hello</p>",
      aiContext: { plannerOutput: { topic: "Internal" } },
      translation: { locale: "en", aiContext: { generation: { model: "gemini" } } },
    };

    await withStubs(async (stub) => {
      stub(postService, "getPublicPostById", async () => ({ ...samplePost }));
      stub(postService, "getPostBySlug", async () => ({ ...samplePost }));
      stub(postService, "getPostToEdit", async () => ({ ...samplePost }));
      stub(PostReview, "findById", () => makeQuery(null));

      const pubRes = await callHandler(controller.getPostByID, {
        params: { id: postId.toString() },
        query: {},
        headers: {},
        cookies: {},
        body: {},
      });
      assert.strictEqual(pubRes.statusCode, 200);
      assert.strictEqual(pubRes.body.post.aiContext, undefined);
      assert.strictEqual(pubRes.body.post.translation.aiContext, undefined);

      const editRes = await callHandler(controller.getPostToEdit, {
        userInfo: { _id: authorId, role: 0 },
        query: { postId: postId.toString() },
      });
      assert.strictEqual(editRes.statusCode, 200);
      assert.ok(editRes.body.post.aiContext);
    });
  });

  // ── 5. AIController.oneClickPublish ─────────────────────────────────────

  await test("AIController.oneClickPublish creates Post & PostTranslation (published:false) and rolls back on failure", async () => {
    const { BrandVoiceService, PublisherOrchestrator } = require("../ai");
    const AIController = require("../controllers/ai.controller");
    const aiCtrl = new AIController();
    const userId = new mongoose.Types.ObjectId();

    await withStubs(async (stub) => {
      stub(BrandVoiceService, "resolveExplicitBrandVoice", async () => undefined);
      stub(PublisherOrchestrator.prototype, "execute", async () => ({
        state: "DONE",
        plan: { title: "1-Click Draft Title" },
        writerOutput: {
          rawMarkdown: "## Intro\n\nGenerated content body",
          blocks: [{ type: "heading", level: 2, content: "Intro" }],
          wordCount: 300,
        },
        seo: {
          slug: "one-click-draft-title",
          metaDescription: "Generated summary",
          keywords: ["ai", "draft"],
        },
        coverImage: { url: "https://cdn.example.com/1click.webp" },
      }));

      let createdPost = null;
      let createdTrans = null;
      stub(Post, "findOne", () => null);
      stub(ArticleVersion, "create", async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));
      stub(Post, "create", async (doc) => {
        createdPost = doc;
        return doc;
      });
      stub(PostTranslation, "findOneAndUpdate", async (_filter, update) => {
        createdTrans = update.$set;
        return createdTrans;
      });

      const res = await callHandler(aiCtrl.oneClickPublish, {
        userInfo: { _id: userId },
        body: { topic: "AI Drafts", language: "en" },
        on: () => {},
      });

      assert.strictEqual(res.body.status, "success");
      assert.strictEqual(createdPost.published, false, "1-Click must NEVER auto-publish Post");
      assert.strictEqual(createdTrans.published, false, "1-Click must NEVER auto-publish PostTranslation");
      assert.strictEqual(createdTrans.locale, "en");
      assert.strictEqual(createdTrans.hero.image.src, "https://cdn.example.com/1click.webp");
      assert.ok(createdTrans.readtime >= 1);

      // Verify rollback if PostTranslation.findOneAndUpdate fails
      let deletedPostId = null;
      let deletedVersionId = null;
      stub(PostTranslation, "findOneAndUpdate", async () => {
        throw new Error("Translation DB failure");
      });
      stub(Post, "findByIdAndDelete", async (id) => {
        deletedPostId = id;
        return null;
      });
      stub(ArticleVersion, "findByIdAndDelete", async (id) => {
        deletedVersionId = id;
        return null;
      });

      let errThrown = false;
      try {
        await callHandler(aiCtrl.oneClickPublish, {
          userInfo: { _id: userId },
          body: { topic: "AI Drafts" },
          on: () => {},
        });
      } catch (err) {
        errThrown = Boolean(err);
      }
      assert.strictEqual(errThrown, true);
      assert.ok(deletedPostId && deletedVersionId, "Partial failure must clean up Post and ArticleVersion");
    });
  });

  // ── 6. ArticleVersionService dedup, sync, rollback, & non-auto-publish ──

  await test("ArticleVersionService deduplicates no-ops, syncs PostTranslation, enforces auth, & preserves published:false on rollback", async () => {
    const authorId = new mongoose.Types.ObjectId();
    const otherUserId = new mongoose.Types.ObjectId();
    const postId = new mongoose.Types.ObjectId();
    const versionStore = [];

    const dbPost = {
      _id: postId,
      title: "Versioned Draft",
      slug: "versioned-draft",
      author: authorId,
      defaultLocale: "en",
      published: false,
      content: "<p>v1 HTML</p>",
      markdown: "v1 md",
      text: "v1 HTML",
      blocks: [],
      currentVersionId: null,
      latestVersion: "1.0",
      async save() { return this; },
    };

    await withStubs(async (stub) => {
      stub(Post, "findById", async () => dbPost);
      stub(ArticleVersion, "findById", (id) =>
        makeQuery(() => versionStore.find((v) => String(v._id) === String(id)) || null)
      );
      stub(ArticleVersion, "findOne", (q) =>
        makeQuery(() =>
          versionStore.find((v) => String(v.articleId) === String(q.articleId) && v.version === q.version) || null
        )
      );
      stub(ArticleVersion, "create", async (doc) => {
        const rec = { _id: new mongoose.Types.ObjectId(), ...doc };
        versionStore.push(rec);
        return rec;
      });
      stub(PostTranslation, "findOne", () => makeQuery({ postId, locale: "en", content: dbPost.content, markdown: dbPost.markdown }));

      const syncedTranslations = [];
      stub(PostTranslation, "findOneAndUpdate", async (_filter, update) => {
        syncedTranslations.push(update.$set);
        return { postId, locale: "en", published: false, ...update.$set };
      });

      // 1. Non-owner rejected with Access denied
      let rejected = false;
      try {
        await articleVersionService.createNewVersion(postId.toString(), otherUserId.toString(), { html: "<p>x</p>" });
      } catch (err) {
        rejected = true;
        assert.ok(err.message.includes("Access denied"));
      }
      assert.strictEqual(rejected, true);

      // 2. Owner creates v1.1 (ensures v1.0 baseline first using post.markdown)
      const v11 = await articleVersionService.createNewVersion(postId.toString(), authorId.toString(), {
        html: RICH_HTML_FIXTURE,
        markdown: "updated md",
        changelog: "Rich HTML edit",
      });
      assert.strictEqual(v11.version.version, "1.1");
      assert.strictEqual(v11.deduplicated, false);
      assert.strictEqual(versionStore[0].markdown, "v1 md", "Initial v1.0 must preserve post.markdown, not post.text");
      assert.ok(syncedTranslations.some((s) => s.content === RICH_HTML_FIXTURE));

      // 3. Identical consecutive snapshot is deduplicated
      const dup = await articleVersionService.createNewVersion(postId.toString(), authorId.toString(), {
        html: RICH_HTML_FIXTURE,
        markdown: "updated md",
      });
      assert.strictEqual(dup.deduplicated, true);
      assert.strictEqual(versionStore.length, 2, "Duplicate snapshot must not insert a new version doc");

      // 4. Verified admin can create v1.2
      const v12 = await articleVersionService.createNewVersion(
        postId.toString(),
        otherUserId.toString(),
        { html: "<p>Admin polished HTML</p>", markdown: "Admin polished" },
        { userRole: 1 }
      );
      assert.strictEqual(v12.version.version, "1.2");

      // 5. Rollback to v1.1 restores RICH_HTML_FIXTURE to BOTH Post and PostTranslation & keeps published:false
      const rb = await articleVersionService.rollbackVersion(postId.toString(), authorId.toString(), "1.1");
      assert.strictEqual(rb.version.version, "1.3");
      assert.strictEqual(dbPost.content, RICH_HTML_FIXTURE);
      assert.strictEqual(dbPost.published, false, "Rollback must NEVER auto-publish a draft");
      assert.strictEqual(rb.post.published, false);
      const lastSync = syncedTranslations[syncedTranslations.length - 1];
      assert.strictEqual(lastSync.content, RICH_HTML_FIXTURE);
      assert.strictEqual(lastSync.published, undefined, "Rollback translation sync must never alter published");
    });
  });

  // ── 7. PostService.publicPost cover URL & PostTranslation parity ────────

  await test("PostService.publicPost validates cover URL and publishes Post + PostTranslation", async () => {
    const postId = new mongoose.Types.ObjectId();

    await withStubs(async (stub) => {
      stub(Post, "findById", () =>
        makeQuery({
          _id: postId,
          title: "Ready Article",
          slug: "ready-article",
          defaultLocale: "en",
          content: "<p>Approved content</p>",
          markdown: "Approved content",
          text: "Approved content",
          category: new mongoose.Types.ObjectId(),
          readtime: 1,
        })
      );
      stub(PostTranslation, "findOne", () => makeQuery(null));
      stub(PostDraft, "findById", () => makeQuery(null));
      stub(PostTranslation, "countDocuments", async () => 0);

      let rejectedUnsafe = false;
      try {
        await postService.publicPost(postId.toString(), { image: "javascript:alert(1)" }, "en");
      } catch (err) {
        rejectedUnsafe = true;
        assert.strictEqual(err.status, 400);
      }
      assert.strictEqual(rejectedUnsafe, true);

      let transSet = null;
      stub(PostTranslation, "findOneAndUpdate", async (_filter, update) => {
        transSet = update.$set;
        return transSet;
      });
      stub(Post, "findByIdAndUpdate", async (_id, update) => ({
        _id: postId,
        published: update.published,
        ...(update || {}),
      }));
      stub(articleVersionService, "recordLiveText", async () => null);
      stub(articleVersionService, "ensureInitialVersion", async () => ({ version: "1.0" }));

      const pubRes = await postService.publicPost(
        postId.toString(),
        { image: "https://cdn.example.com/approved.webp", description: "Approved desc" },
        "en"
      );
      assert.strictEqual(pubRes.published, true);
      assert.strictEqual(transSet.published, true);
      assert.strictEqual(transSet["hero.image.src"], "https://cdn.example.com/approved.webp");
    });
  });

  console.log(`\n======================================================================`);
  console.log(`  RESULTS: ${passed} passed, ${failed} failed`);
  console.log(`======================================================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
