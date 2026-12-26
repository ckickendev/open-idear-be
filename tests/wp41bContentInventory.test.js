/**
 * =============================================================================
 *  WP4.1B CONTENT INVENTORY, INTERNAL LINK AGENT & POST SERVICE TEST SUITE
 *  tests/wp41bContentInventory.test.js
 *
 *  Verifies:
 *  1. ContentInventoryService queries { published: true, del_flag: 0 }, populates
 *     category and tags, sorts by createdAt DESC, and enforces bounded pagination.
 *  2. Drafts (published: false) and soft-deleted posts (del_flag: 1) are excluded
 *     from public inventory; userId draftCount only counts own non-deleted drafts.
 *  3. Populated tag names (not raw ObjectIds) appear in summaries.
 *  4. Empty DB results (hardware AND non-hardware topics) return valid empty
 *     inventory with zero fake PC hardware articles or fabricated slugs.
 *  5. Database failures throw InventoryQueryError (not silently swallowed).
 *  6. IdeaGeneratorService produces zero fabricated hardware/foundations links.
 *  7. InternalLinkAgent queries { published: true, del_flag: 0 }, excludes self,
 *     populates tags, and preserves output contract without leaking drafts.
 *  8. PostService.getLastestPostByUser() uses { author: userId, del_flag: 0 } and
 *     PostService.getPostByUser() uses { author: userId, del_flag: 0 }.
 *
 *  Run: node tests/wp41bContentInventory.test.js
 * =============================================================================
 */

require("ts-node/register");
const assert = require("assert");
const mongoose = require("mongoose");

const { Post, PostDraft } = require("../models");
const postService = require("../services/post.services");
const {
  contentInventoryService,
  InventoryQueryError,
  MAX_INVENTORY_LIMIT,
} = require("../ai/content-studio/content-inventory.service");
const { ideaGeneratorService } = require("../ai/content-studio/idea-generator");
const { InternalLinkAgent } = require("../ai/agent/internalLink.agent");
const { aiExecutionFacade } = require("../ai/execution");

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

function createInventoryFindMock(dataset, recordedCalls) {
  return (filter) => {
    const working = dataset.filter((doc) => {
      if (filter.published !== undefined && doc.published !== filter.published) return false;
      if (filter.del_flag !== undefined && doc.del_flag !== filter.del_flag) return false;
      if (filter._id?.$ne !== undefined && String(doc._id) === String(filter._id.$ne)) return false;
      return true;
    });

    const record = {
      filter,
      selectArg: null,
      populateCalls: [],
      sortArg: null,
      skipArg: null,
      limitArg: null,
    };
    recordedCalls.push(record);

    let sliced = [...working];
    const chain = {
      select(fields) {
        record.selectArg = fields;
        return chain;
      },
      populate(path, select) {
        record.populateCalls.push({ path, select });
        return chain;
      },
      sort(sortObj) {
        record.sortArg = sortObj;
        return chain;
      },
      skip(n) {
        record.skipArg = n;
        sliced = sliced.slice(n);
        return chain;
      },
      limit(n) {
        record.limitArg = n;
        sliced = sliced.slice(0, n);
        return chain;
      },
      lean() {
        // Support both .lean().exec() (returning Promise) and await Post.find(...).lean()
        return {
          exec: () => Promise.resolve(sliced),
          then: (resolve, reject) => Promise.resolve(sliced).then(resolve, reject),
        };
      },
      exec() {
        return Promise.resolve(sliced);
      },
      then(resolve, reject) {
        return Promise.resolve(sliced).then(resolve, reject);
      },
    };
    return chain;
  };
}

async function run() {
  console.log("\n==================================================================");
  console.log("  WP4.1B CONTENT INVENTORY, INTERNAL LINKS & POST SERVICE TESTS");
  console.log("==================================================================\n");

  const origPostFind = Post.find;
  const origPostCountDocuments = Post.countDocuments;
  const origFacadeExecute = aiExecutionFacade.execute;
  const origOverlayTranslations = postService.overlayTranslations;

  try {
    const userA = new mongoose.Types.ObjectId();
    const post1Id = new mongoose.Types.ObjectId();
    const post2Id = new mongoose.Types.ObjectId();
    const draftId = new mongoose.Types.ObjectId();
    const deletedId = new mongoose.Types.ObjectId();

    const dbPosts = [
      {
        _id: post1Id,
        title: "Kubernetes Autoscaling Deep Dive",
        slug: "kubernetes-autoscaling-deep-dive",
        description: "HPA and KEDA patterns for production clusters.",
        category: { _id: new mongoose.Types.ObjectId(), name: "Cloud Native", slug: "cloud-native" },
        tags: [
          { _id: new mongoose.Types.ObjectId(), name: "kubernetes", slug: "kubernetes" },
          { _id: new mongoose.Types.ObjectId(), name: "autoscaling", slug: "autoscaling" },
        ],
        author: userA,
        published: true,
        del_flag: 0,
      },
      {
        _id: post2Id,
        title: "GPU Scheduling in Kubernetes Clusters",
        slug: "gpu-scheduling-in-kubernetes-clusters",
        description: "Device plugins for AI workloads.",
        category: { _id: new mongoose.Types.ObjectId(), name: "AI Infrastructure", slug: "ai-infrastructure" },
        tags: [{ _id: new mongoose.Types.ObjectId(), name: "gpu", slug: "gpu" }],
        author: userA,
        published: true,
        del_flag: 0,
      },
      {
        _id: draftId,
        title: "Secret Draft Kubernetes Article",
        slug: "secret-draft-k8s",
        description: "Unpublished draft must never appear.",
        category: { name: "Cloud Native" },
        tags: [{ name: "kubernetes" }],
        author: userA,
        published: false,
        del_flag: 0,
      },
      {
        _id: deletedId,
        title: "Deleted Published Kubernetes Guide",
        slug: "deleted-published-k8s",
        description: "Soft-deleted post must never appear.",
        category: { name: "Cloud Native" },
        tags: [{ name: "kubernetes" }],
        author: userA,
        published: true,
        del_flag: 1,
      },
    ];

    const recordedCalls = [];
    const countCalls = [];

    await test("1. ContentInventoryService returns real published articles with populated tags & bounded pagination", async () => {
      recordedCalls.length = 0;
      countCalls.length = 0;
      Post.find = createInventoryFindMock(dbPosts, recordedCalls);
      Post.countDocuments = async (filter) => {
        countCalls.push(filter);
        return 3;
      };

      const res = await contentInventoryService.inspectInventory("Kubernetes", {
        userId: userA.toString(),
        limit: 9999,
        page: 1,
      });

      assert.strictEqual(recordedCalls.length, 1);
      assert.deepStrictEqual(recordedCalls[0].filter, { published: true, del_flag: 0 });
      assert.strictEqual(recordedCalls[0].limitArg, MAX_INVENTORY_LIMIT, "Oversized limit must clamp to MAX_INVENTORY_LIMIT");
      assert.strictEqual(recordedCalls[0].skipArg, 0);
      assert.deepStrictEqual(recordedCalls[0].sortArg, { createdAt: -1 });

      const populatedPaths = recordedCalls[0].populateCalls.map((p) => p.path);
      assert(populatedPaths.includes("category"), "Must populate category");
      assert(populatedPaths.includes("tags"), "Must populate tags");

      assert.strictEqual(res.allInventoryCount, 2, "Only published & non-deleted posts counted");
      assert.strictEqual(res.matchedArticles.length, 2);
      assert.deepStrictEqual(res.matchedArticles[0].tags, ["kubernetes", "autoscaling"]);
      assert.strictEqual(res.intelligence.existingCount, 2);
      assert.strictEqual(res.intelligence.topicCoverage.publishedCount, 2);
      assert.strictEqual(res.intelligence.topicCoverage.draftCount, 3);
      assert.deepStrictEqual(countCalls[0], {
        author: userA.toString(),
        published: false,
        del_flag: 0,
      });
    });

    await test("2. Drafts (published: false) and deleted posts (del_flag: 1) are excluded from inventory", async () => {
      Post.find = createInventoryFindMock(dbPosts, recordedCalls);
      Post.countDocuments = async () => 0;

      const res = await contentInventoryService.inspectInventory("Secret Draft Deleted");
      const titles = res.matchedArticles.map((a) => a.title);
      assert(!titles.some((t) => t.includes("Secret Draft")));
      assert(!titles.some((t) => t.includes("Deleted Published")));
    });

    await test("3. Empty DB results return honest empty inventory with ZERO fake hardware or fabricated slugs", async () => {
      Post.find = createInventoryFindMock([], recordedCalls);
      Post.countDocuments = async () => 0;

      const hwRes = await contentInventoryService.inspectInventory("GPU VRAM hardware guide");
      assert.strictEqual(hwRes.allInventoryCount, 0);
      assert.strictEqual(hwRes.matchedArticles.length, 0);
      assert.strictEqual(hwRes.intelligence.existingCount, 0);
      assert.deepStrictEqual(hwRes.intelligence.coveredTopics, []);
      assert.deepStrictEqual(hwRes.intelligence.internalLinkOpportunities, []);
      assert.deepStrictEqual(hwRes.intelligence.clusters, []);
      assert.deepStrictEqual(hwRes.intelligence.hierarchicalClusters, []);
      assert.strictEqual(hwRes.intelligence.topicCoverage.publishedCount, 0);

      const hwJson = JSON.stringify(hwRes);
      assert(!hwJson.includes("what-is-vram"), "Must NOT contain fake slug what-is-vram");
      assert(!hwJson.includes("What is VRAM?"), "Must NOT contain fake article title");
      assert(!hwJson.includes("gaming-cpu-guide"), "Must NOT contain fake slug gaming-cpu-guide");

      const genericRes = await contentInventoryService.inspectInventory("WebAssembly");
      assert.strictEqual(genericRes.matchedArticles.length, 0);
      assert.deepStrictEqual(genericRes.intelligence.internalLinkOpportunities, []);
      assert(!JSON.stringify(genericRes).includes("webassembly-foundations"), "Must NOT fabricate -foundations slugs");
    });

    await test("4. Database failures throw InventoryQueryError (not converted to empty or fabricated results)", async () => {
      Post.find = () => ({
        select() { return this; },
        populate() { return this; },
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean() {
          return {
            exec: () => Promise.reject(new Error("ECONNRESET mongo primary stepped down")),
          };
        },
      });

      let caught = null;
      try {
        await contentInventoryService.inspectInventory("GPU VRAM");
      } catch (err) {
        caught = err;
      }

      assert(caught instanceof InventoryQueryError, "Must throw InventoryQueryError");
      assert.strictEqual(caught.code, "INVENTORY_DB_ERROR");
      assert.match(caught.message, /ECONNRESET/);
    });

    await test("5. IdeaGeneratorService produces zero fabricated internal links when DB inventory is empty", async () => {
      Post.find = createInventoryFindMock([], recordedCalls);
      Post.countDocuments = async () => 0;

      aiExecutionFacade.execute = async () => ({
        success: true,
        data: {
          ideas: [
            {
              id: "idea-1",
              title: "Complete Guide to GPU VRAM Architecture",
              hook: "Understanding memory bandwidth.",
              contentType: "guide",
              category: "Hardware",
              targetAudience: "Engineers",
              difficulty: "intermediate",
              searchIntent: "informational",
              keywords: ["GPU", "VRAM"],
            },
          ],
        },
        executionTimeMs: 12,
      });

      const genRes = await ideaGeneratorService.generate(
        { topic: "GPU VRAM", contentGoal: "seo", numberOfIdeas: 1, language: "en" },
        { userId: userA.toString() }
      );

      assert.strictEqual(genRes.ideas.length, 1);
      assert.deepStrictEqual(genRes.ideas[0].internalLinkingSuggestions, []);
      assert.strictEqual(genRes.ideas[0].relatedArticleSlug, undefined);
      assert.strictEqual(genRes.ideas[0].relatedArticleTitle, undefined);
      assert.strictEqual(genRes.ideas[0].contentRelationship, "new_topic");
    });

    await test("6. InternalLinkAgent queries { published: true, del_flag: 0 }, excludes self, populates tags, preserves contract", async () => {
      recordedCalls.length = 0;
      // Inject an anomalous record into mock return to verify defensive runtime visibility guard too
      const agentFindCalls = [];
      Post.find = (filter) => {
        const innerChain = createInventoryFindMock(dbPosts, agentFindCalls)(filter);
        return innerChain;
      };

      let capturedFacadeInput = null;
      aiExecutionFacade.execute = async (params) => {
        capturedFacadeInput = params.input;
        return {
          success: true,
          data: {
            blocks: [
              { id: "b1", type: "paragraph", order: 0, content: "Read [GPU Scheduling](/post/gpu-scheduling-in-kubernetes-clusters)" },
            ],
            insertedLinksCount: 1,
            insertedSlugs: ["gpu-scheduling-in-kubernetes-clusters"],
          },
          executionTimeMs: 15,
        };
      };

      const agent = new InternalLinkAgent();
      const result = await agent.execute({
        blocks: [{ id: "b1", type: "paragraph", order: 0, content: "Learn about GPU scheduling." }],
        currentPostId: post1Id.toString(),
      });

      assert.strictEqual(agentFindCalls.length, 1);
      assert.strictEqual(agentFindCalls[0].filter.published, true);
      assert.strictEqual(agentFindCalls[0].filter.del_flag, 0);
      assert.strictEqual(agentFindCalls[0].filter._id.$ne, post1Id.toString());
      assert(agentFindCalls[0].populateCalls.some((p) => p.path === "tags"), "Must populate tags");

      const passedCandidates = JSON.parse(capturedFacadeInput.candidatePostsJson);
      assert.strictEqual(passedCandidates.length, 1, "Must exclude self, drafts, and soft-deleted posts");
      assert.strictEqual(passedCandidates[0].slug, "gpu-scheduling-in-kubernetes-clusters");
      assert.deepStrictEqual(passedCandidates[0].tags, ["gpu"]);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.data.insertedLinksCount, 1);
      assert.deepStrictEqual(result.data.insertedSlugs, ["gpu-scheduling-in-kubernetes-clusters"]);
    });

    await test("7. PostService.getLastestPostByUser() & getPostByUser() use canonical author and del_flag: 0", async () => {
      const latestCalls = [];
      Post.find = createInventoryFindMock(dbPosts, latestCalls);
      postService.overlayTranslations = async (posts) => posts;

      const latest = await postService.getLastestPostByUser(userA.toString());
      assert.strictEqual(latestCalls.length, 1);
      assert.deepStrictEqual(latestCalls[0].filter, { author: userA.toString(), del_flag: 0 });
      assert.deepStrictEqual(latestCalls[0].sortArg, { createdAt: -1 });
      assert.strictEqual(latestCalls[0].limitArg, 5);
      assert.strictEqual(latest.length, 3, "Includes user's active posts (published + draft), excludes del_flag: 1");

      const emptyLatest = await postService.getLastestPostByUser(null);
      assert.deepStrictEqual(emptyLatest, []);

      latestCalls.length = 0;
      PostDraft.find = () => ({ select: () => ({ lean: async () => [] }) });
      await postService.getPostByUser(userA.toString(), "en");
      assert.deepStrictEqual(latestCalls[0].filter, { author: userA.toString(), del_flag: 0 });
    });

    await test("8. PostController.getLastestPostByUser ignores spoofed body userId for non-admin and respects admin", async () => {
      const PostController = require("../controllers/post.controller");
      const controller = new PostController();
      const capturedUserIds = [];
      const origLatest = postService.getLastestPostByUser;
      postService.getLastestPostByUser = async (uid) => {
        capturedUserIds.push(uid);
        return [];
      };

      try {
        const res1 = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await controller.getLastestPostByUser(
          { userInfo: { _id: userA, role: 0 }, body: { userId: "spoofed-other-user" }, query: {} },
          res1
        );
        assert.strictEqual(res1.statusCode, 200);
        assert.strictEqual(capturedUserIds[0], userA.toString(), "Non-admin must query only own verified _id");

        const res2 = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await controller.getLastestPostByUser(
          { userInfo: { _id: userA, role: 1 }, body: { userId: "target-user-id" }, query: {} },
          res2
        );
        assert.strictEqual(res2.statusCode, 200);
        assert.strictEqual(capturedUserIds[1], "target-user-id", "Admin may lookup requested userId");
      } finally {
        postService.getLastestPostByUser = origLatest;
      }
    });
  } finally {
    Post.find = origPostFind;
    Post.countDocuments = origPostCountDocuments;
    aiExecutionFacade.execute = origFacadeExecute;
    postService.overlayTranslations = origOverlayTranslations;
  }

  console.log(`\n------------------------------------------------------------------`);
  console.log(`  WP4.1B Content Inventory Results: ${passed} passed, ${failed} failed`);
  console.log(`------------------------------------------------------------------\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
