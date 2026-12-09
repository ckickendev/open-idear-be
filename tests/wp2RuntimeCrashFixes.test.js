/**
 * =============================================================================
 *  WP2 RUNTIME CRASH FIXES REGRESSION TEST SUITE
 *  tests/wp2RuntimeCrashFixes.test.js
 *
 *  Covers:
 *  - Task 1: Image generation & editing auth context (req.userInfo._id)
 *  - Task 2: Provider interface compatibility (getDefault + generateJSON + tutorService)
 *  - Task 3: Publisher cover image pipeline (userId, coverSource, searchImages)
 *  - Task 4: OCR payload contract ({ type: "image", mimeType, base64Data })
 *  - Task 5: Diagram agent schema compatibility (canonical enum + legacy aliases)
 *
 *  Run: node -r ts-node/register tests/wp2RuntimeCrashFixes.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const axios = require("axios");

const TEST_SECRET = "wp2-test-jwt-secret-key-2026";
process.env.SECRET_KEY = TEST_SECRET;

const {
  User,
  Lesson,
  Chapter,
  Course,
  LessonIntelligence,
  KnowledgeCheck,
  TutorSession,
  TutorMessage,
  KnowledgeCheckAttempt,
  ObjectiveMastery,
  Enrollment,
} = require("../models");
const AIController = require("../controllers/ai.controller");
const CourseIntelligenceController = require("../controllers/courseIntelligence.controller");
const courseIntelligenceService = require("../services/courseIntelligence.services");
const knowledgeCheckService = require("../services/knowledgeCheck.services");
const tutorService = require("../services/tutor.services");
const aiJobService = require("../services/aiJob.services");
const { transcriptProvider } = require("../ai/course-intelligence/transcript.provider");
const { providerRegistry } = require("../ai/provider");
const { aiImageGenerationOrchestratorService } = require("../services/aiImageGeneration.services");
const { aiImageEditingOrchestratorService } = require("../services/aiImageEditing.services");
const { PublisherOrchestrator } = require("../ai/publisher/publisherOrchestrator");
const { PublisherCoverImageService } = require("../ai/publisher/publisherCoverImage.service");
const { imageSearchService } = require("../services/imageSearch.service");
const { ocrService } = require("../services/ocr.services");
const {
  DiagramAgent,
  DiagramResultSchema,
  CANONICAL_DIAGRAM_TYPES,
} = require("../ai/agent/diagram.agent");
const { aiExecutionFacade } = require("../ai/execution");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    passed++;
  } catch (err) {
    console.error(`  \x1b[31m✗\x1b[0m ${name}`);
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
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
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
            // non-JSON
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

async function run() {
  console.log("\n=== WP2 Runtime Crash Fixes Tests ===\n");

  const userId = new mongoose.Types.ObjectId();
  const token = jwt.sign({ email: "wp2@openidear.test" }, TEST_SECRET, {
    algorithm: "HS256",
    expiresIn: "1h",
  });

  // ---------------------------------------------------------------------------
  // TASK 1: Image Generation & Editing Auth Context
  // ---------------------------------------------------------------------------
  const origUserFindOne = User.findOne;
  const origGenAndSave = aiImageGenerationOrchestratorService.generateAndSave;
  const origEditAndSave = aiImageEditingOrchestratorService.editAndSave;

  User.findOne = ({ email }) => ({
    select: async () =>
      email === "wp2@openidear.test"
        ? { _id: userId, email, role: 0, activate: true }
        : null,
  });

  const aiCtrl = new AIController();
  const app = express();
  app.use(express.json());
  app.use("/", aiCtrl._router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await test("T1.1 POST /ai/v1/image/generate passes req.userInfo._id without crashing", async () => {
      let capturedUserId = null;
      aiImageGenerationOrchestratorService.generateAndSave = async (uid, opts) => {
        capturedUserId = uid;
        return { assets: [{ _id: "img1" }], providerId: "mock", revisedPrompts: [opts.prompt] };
      };

      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/image/generate`,
        { prompt: "Isometric server architecture", aspectRatio: "16:9", style: "illustration" },
        { Authorization: `Bearer ${token}` }
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(String(capturedUserId), userId.toString());
    });

    await test("T1.2 POST /ai/v1/image/edit passes req.userInfo._id without crashing", async () => {
      let capturedUserId = null;
      aiImageEditingOrchestratorService.editAndSave = async (uid, opts) => {
        capturedUserId = uid;
        return {
          asset: { _id: "edited1" },
          operation: opts.params.operation,
          summary: "done",
          sourceMediaId: opts.sourceMediaId,
        };
      };

      const res = await httpRequest(
        "POST",
        `${baseUrl}/ai/v1/image/edit`,
        { sourceMediaId: new mongoose.Types.ObjectId().toString(), operation: "remove-background" },
        { Authorization: `Bearer ${token}` }
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(String(capturedUserId), userId.toString());
    });

    await test("T1.3 generateImage and editImage return 401 when user context is missing", async () => {
      let status1 = 200;
      const res1 = { status(c) { status1 = c; return this; }, json() { return this; } };
      await aiCtrl.generateImage({ body: { prompt: "test" } }, res1, () => {});
      assert.strictEqual(status1, 401);

      let status2 = 200;
      const res2 = { status(c) { status2 = c; return this; }, json() { return this; } };
      await aiCtrl.editImage(
        { body: { sourceMediaId: "abc", operation: "remove-background" } },
        res2,
        () => {}
      );
      assert.strictEqual(status2, 401);
    });
  } finally {
    aiImageGenerationOrchestratorService.generateAndSave = origGenAndSave;
    aiImageEditingOrchestratorService.editAndSave = origEditAndSave;
    await new Promise((r) => server.close(r));
  }

  // ---------------------------------------------------------------------------
  // TASK 2: Provider Interface Compatibility & tutorService wiring
  // ---------------------------------------------------------------------------
  const origProviders = providerRegistry.list();
  const mockProviderId = "wp2-mock-provider";

  // Mock DB methods for CourseIntelligence / KnowledgeCheck / Tutor
  const origVerifyLesson = courseIntelligenceService.verifyLessonOwnership;
  const origCreateOrFindJob = aiJobService.createOrFindJob;
  const origCompleteJob = aiJobService.completeJob;
  const origFailJob = aiJobService.failJob;
  const origIntelFindOne = LessonIntelligence.findOne;
  const origIntelSave = LessonIntelligence.prototype.save;
  const origKcFindOne = KnowledgeCheck.findOne;
  const origKcSave = KnowledgeCheck.prototype.save;
  const origVerifyTutorAccess = tutorService.verifyLearnerLessonAccess;
  const origTutorSessionFindOne = TutorSession.findOne;
  const origTutorSessionSave = TutorSession.prototype.save;
  const origTutorMsgSave = TutorMessage.prototype.save;
  const origTutorMsgFind = TutorMessage.find;
  const origAttemptFindOne = KnowledgeCheckAttempt.findOne;
  const origMasteryFind = ObjectiveMastery.find;
  const origGetOrCreateSession = tutorService.getOrCreateSession;

  const lessonId = new mongoose.Types.ObjectId();
  const courseId = new mongoose.Types.ObjectId();
  const chapterId = new mongoose.Types.ObjectId();

  try {
    await test("T2.1 CourseIntelligenceController properly imports and invokes tutorService", async () => {
      const ctrl = new CourseIntelligenceController();
      let called = false;
      tutorService.getOrCreateSession = async (uid, lid) => {
        called = true;
        return { _id: "sess1", user: uid, lesson: lid };
      };
      let jsonOut = null;
      const res = {
        status() { return this; },
        json(d) { jsonOut = d; return this; },
      };
      await ctrl.getTutorSession(
        { params: { lessonId: lessonId.toString() }, userInfo: { _id: userId } },
        res,
        (err) => { if (err) throw err; }
      );
      assert.strictEqual(called, true);
      assert.strictEqual(jsonOut.status, "success");
    });

    // Clear any existing providers temporarily so our mock is default
    for (const id of origProviders) providerRegistry.unregister(id);

    courseIntelligenceService.verifyLessonOwnership = async () => ({
      lesson: { _id: lessonId, title: "Intro to Redis", description: "Caching", content: "Redis content", media: null },
      chapter: { _id: chapterId, title: "Ch 1" },
      course: { _id: courseId, title: "Backend 101", instructor: userId },
    });
    aiJobService.createOrFindJob = async () => ({ job: { _id: new mongoose.Types.ObjectId() }, isExisting: false, isProcessing: false });
    aiJobService.completeJob = async () => {};
    aiJobService.failJob = async () => {};
    LessonIntelligence.findOne = () => ({ sort: async () => null });
    LessonIntelligence.prototype.save = async function () { return this; };

    await test("T2.2 courseIntelligenceService.analyzeLesson uses providerRegistry.getDefault() and provider.generateJSON()", async () => {
      let usedGenerateJSON = false;
      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          usedGenerateJSON = true;
          return {
            data: {
              summary: { short: "Short Redis summary", detailed: "Detailed Redis summary" },
              keyPoints: ["In-memory store"],
              learningObjectives: ["Understand Redis"],
              concepts: ["Caching"],
              keywords: ["redis"],
              suggestedVideoChapters: [{ timestamp: "00:00", seconds: 0, title: "Intro", summary: "Overview" }],
            },
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const result = await courseIntelligenceService.analyzeLesson(lessonId.toString(), userId, { language: "en" });
      assert.strictEqual(usedGenerateJSON, true);
      assert.strictEqual(result.status, "completed");
      assert.strictEqual(result.summary.short, "Short Redis summary");
    });

    await test("T2.3 courseIntelligenceService.analyzeLesson fails cleanly on malformed structured output", async () => {
      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          return { data: null, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      await assert.rejects(
        () => courseIntelligenceService.analyzeLesson(lessonId.toString(), userId),
        /malformed structured output/i
      );
    });

    await test("T2.4 knowledgeCheckService.generateKnowledgeCheck uses generateJSON and handles malformed output", async () => {
      LessonIntelligence.findOne = () => ({
        sort: async () => ({
          version: 1,
          status: "completed",
          transcript: { text: "Redis transcript", language: "en" },
          learningObjectives: ["Learn Redis"],
          keyPoints: ["Fast"],
          concepts: ["Cache"],
        }),
      });
      KnowledgeCheck.findOne = () => ({ sort: async () => null });
      KnowledgeCheck.prototype.save = async function () { return this; };

      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          return {
            data: {
              questions: [
                {
                  id: "q1",
                  question: "What is Redis?",
                  options: [
                    { id: "a", text: "In-memory data store" },
                    { id: "b", text: "CSS framework" },
                  ],
                  correctOptionId: "a",
                  explanation: "Redis is an in-memory store.",
                  cognitiveLevel: "remember",
                },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const kc = await knowledgeCheckService.generateKnowledgeCheck(lessonId.toString(), userId, { count: 3 });
      assert.strictEqual(kc.status, "ready");
      assert.strictEqual(kc.questions.length, 1);

      // Provider error test
      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() { throw new Error("Provider rate limit"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });
      await assert.rejects(
        () => knowledgeCheckService.generateKnowledgeCheck(lessonId.toString(), userId),
        /Provider rate limit/
      );
    });

    await test("T2.5 tutorService.sendMessage uses generateJSON and falls back gracefully on provider error", async () => {
      tutorService.verifyLearnerLessonAccess = async () => ({
        lesson: { _id: lessonId, title: "Intro to Redis", description: "Caching", media: null },
        chapter: { _id: chapterId, title: "Ch 1" },
        course: { _id: courseId, title: "Backend 101", instructor: userId },
      });
      const sessObj = {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        course: courseId,
        lesson: lessonId,
        messageCount: 0,
        async save() { return this; },
      };
      TutorSession.findOne = async () => sessObj;
      TutorSession.prototype.save = async function () { return this; };
      TutorMessage.prototype.save = async function () { return this; };
      TutorMessage.find = () => ({ sort: () => ({ limit: async () => [] }) });
      KnowledgeCheckAttempt.findOne = () => ({ sort: async () => null });
      ObjectiveMastery.find = async () => [];

      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() {
          return {
            data: {
              answer: "Redis stores data in memory for sub-millisecond reads.",
              grounded: true,
              confidence: "high",
              references: [{ type: "concept", label: "Caching" }],
              suggestedFollowUps: ["How does persistence work?"],
            },
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          };
        },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const masteryService = require("../services/mastery.services");
      const origRecordEvidence = masteryService.recordEvidence;
      masteryService.recordEvidence = async () => ({});
      try {
        const okRes = await tutorService.sendMessage({
          userId,
          lessonId: lessonId.toString(),
          sessionId: sessObj._id.toString(),
          message: "Explain Redis",
        });
        assert.strictEqual(okRes.assistantMessage.grounded, true);
        assert(okRes.assistantMessage.content.includes("Redis stores data"));
      } finally {
        masteryService.recordEvidence = origRecordEvidence;
      }

      // Provider failure -> graceful fallback message
      providerRegistry.register({
        id: mockProviderId,
        async generate() { throw new Error("unexpected"); },
        async generateJSON() { throw new Error("Upstream timeout"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      const failRes = await tutorService.sendMessage({
        userId,
        lessonId: lessonId.toString(),
        sessionId: sessObj._id.toString(),
        message: "Explain Redis again",
      });
      assert.strictEqual(failRes.assistantMessage.grounded, false);
      assert.strictEqual(failRes.assistantMessage.confidence, "low");
    });

    await test("T2.6 transcriptProvider falls back cleanly when no provider is registered", async () => {
      providerRegistry.unregister(mockProviderId);
      const t = await transcriptProvider.transcribe({ title: "Redis Basics", duration: 60 });
      assert.strictEqual(t.status, "ready");
      assert.strictEqual(t.provider, "ai_synthesis");
    });
  } finally {
    providerRegistry.unregister(mockProviderId);
    courseIntelligenceService.verifyLessonOwnership = origVerifyLesson;
    aiJobService.createOrFindJob = origCreateOrFindJob;
    aiJobService.completeJob = origCompleteJob;
    aiJobService.failJob = origFailJob;
    LessonIntelligence.findOne = origIntelFindOne;
    LessonIntelligence.prototype.save = origIntelSave;
    KnowledgeCheck.findOne = origKcFindOne;
    KnowledgeCheck.prototype.save = origKcSave;
    tutorService.verifyLearnerLessonAccess = origVerifyTutorAccess;
    tutorService.getOrCreateSession = origGetOrCreateSession;
    TutorSession.findOne = origTutorSessionFindOne;
    TutorSession.prototype.save = origTutorSessionSave;
    TutorMessage.prototype.save = origTutorMsgSave;
    TutorMessage.find = origTutorMsgFind;
    KnowledgeCheckAttempt.findOne = origAttemptFindOne;
    ObjectiveMastery.find = origMasteryFind;
    User.findOne = origUserFindOne;
  }

  // ---------------------------------------------------------------------------
  // TASK 3: Publisher Cover Image Pipeline
  // ---------------------------------------------------------------------------
  const origSearchImages = imageSearchService.searchImages;

  try {
    await test("T3.1 PublisherOrchestrator.createContext preserves userId and coverSource", () => {
      const orch = new PublisherOrchestrator();
      const ctx = orch.createContext({
        topic: "Kubernetes Ingress",
        userId: userId.toString(),
        coverSource: "ai",
      });
      assert.strictEqual(ctx.input.userId, userId.toString());
      assert.strictEqual(ctx.input.coverSource, "ai");

      const ctxNone = orch.createContext({
        topic: "Kubernetes Ingress",
        userId: userId.toString(),
        coverSource: "none",
      });
      assert.strictEqual(ctxNone.input.coverSource, "none");
    });

    await test("T3.2 PublisherOrchestrator.execute propagates userId & coverSource and respects coverSource='none'", async () => {
      const mockPlanner = {
        execute: async () => ({
          success: true,
          data: { title: "K8s Guide", keywords: ["k8s"], outline: [] },
        }),
      };
      const mockWriter = {
        execute: async () => ({
          success: true,
          data: { blocks: [], rawMarkdown: "# K8s", wordCount: 500 },
        }),
      };
      const mockSeo = {
        execute: async () => ({
          success: true,
          data: { slug: "k8s-guide", metaDescription: "desc", category: "devops", tags: ["k8s"] },
        }),
      };
      const mockValidator = {
        validate: () => ({ valid: true, score: 100, issues: [] }),
      };

      let coverCalls = [];
      const mockCoverSvc = {
        generateAndSaveCoverImage: async (params) => {
          coverCalls.push(params);
          return { url: "https://example.com/cover.jpg", alt: "alt", prompt: "", width: 1200, height: 630, createdByAI: params.source === "ai" };
        },
      };

      const orch = new PublisherOrchestrator(mockPlanner, mockWriter, mockSeo, mockValidator, mockCoverSvc);

      const resNone = await orch.execute({ topic: "K8s", userId: userId.toString(), coverSource: "none" });
      assert.strictEqual(resNone.state, "DONE");
      assert.strictEqual(resNone.coverImage, undefined);
      assert.strictEqual(coverCalls.length, 0);

      const resAi = await orch.execute({ topic: "K8s", userId: userId.toString(), coverSource: "ai" });
      assert.strictEqual(resAi.state, "DONE");
      assert.strictEqual(coverCalls.length, 1);
      assert.strictEqual(coverCalls[0].userId, userId.toString());
      assert.strictEqual(coverCalls[0].source, "ai");
    });

    await test("T3.3 PublisherCoverImageService calls imageSearchService.searchImages with string query & userId", async () => {
      let capturedInput = null;
      imageSearchService.searchImages = async (input) => {
        capturedInput = input;
        return [
          {
            id: "stock-1",
            imageUrl: "https://images.unsplash.com/photo-test",
            url: "https://images.unsplash.com/photo-test",
            alt: "Server rack",
            width: 1200,
            height: 630,
            sourceProvider: "unsplash",
            author: "Jane Doe",
            attributionUrl: "https://unsplash.com/@janedoe",
          },
        ];
      };

      const svc = new PublisherCoverImageService();
      const result = await svc.generateAndSaveCoverImage({
        title: "Distributed Systems",
        userId: userId.toString(),
        source: "internet",
      });

      assert.strictEqual(typeof capturedInput.query, "string");
      assert.strictEqual(capturedInput.query, "Distributed Systems");
      assert.strictEqual(capturedInput.userId, userId.toString());
      assert.strictEqual(capturedInput.orientation, "landscape");
      assert.strictEqual(result.createdByAI, false);
      assert.strictEqual(result.url, "https://images.unsplash.com/photo-test");
    });

    await test("T3.4 PublisherCoverImageService falls back cleanly when image search returns empty or throws", async () => {
      const MediaModel = require("../models/media.schema");
      const origMediaCreate = MediaModel.create;
      const origCloudName = process.env.CLOUDINARY_CLOUD_NAME;
      delete process.env.CLOUDINARY_CLOUD_NAME;
      MediaModel.create = async (doc) => doc;
      try {
        imageSearchService.searchImages = async () => {
          throw new Error("Unsplash 503");
        };
        const mockImageAgent = {
          execute: async () => ({
            success: true,
            data: { prompt: "Clean tech banner", altText: "Tech banner" },
          }),
        };
        const svc = new PublisherCoverImageService(mockImageAgent);
        const result = await svc.generateAndSaveCoverImage({
          title: "Fallback Test",
          userId: userId.toString(),
          source: "internet",
        });
        assert.strictEqual(result.createdByAI, true);
        assert(result.url.startsWith("https://"));
      } finally {
        MediaModel.create = origMediaCreate;
        if (origCloudName !== undefined) process.env.CLOUDINARY_CLOUD_NAME = origCloudName;
      }
    });
  } finally {
    imageSearchService.searchImages = origSearchImages;
  }

  // ---------------------------------------------------------------------------
  // TASK 4: OCR Payload Contract
  // ---------------------------------------------------------------------------
  const origAxiosGet = axios.get;
  try {
    await test("T4.1 ocrService.performOCR sends canonical AIImagePart { type, mimeType, base64Data }", async () => {
      let sentMessages = null;
      providerRegistry.register({
        id: mockProviderId,
        async generate(messages) {
          sentMessages = messages;
          return {
            text: JSON.stringify({
              ocrText: "Hello OpenIdear",
              language: "en",
              confidence: 0.98,
              ocrBlocks: [{ text: "Hello OpenIdear", x: 1, y: 2, w: 30, h: 10 }],
            }),
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
        async generateJSON() { throw new Error("unexpected"); },
        async *stream() { return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }; },
      });

      axios.get = async () => ({
        data: Buffer.from("fake-png-bytes"),
        headers: { "content-type": "image/png" },
      });

      const res = await ocrService.performOCR("https://cdn.example.com/shot.png", "image/jpg; charset=utf-8");
      assert.strictEqual(res.ocrText, "Hello OpenIdear");
      assert.strictEqual(res.ocrBlocks.length, 1);

      const imagePart = sentMessages[0].content.find((p) => p.type === "image");
      assert(imagePart, "Image part must be present");
      assert.strictEqual(imagePart.mimeType, "image/jpeg");
      assert.strictEqual(imagePart.base64Data, Buffer.from("fake-png-bytes").toString("base64"));
      assert.strictEqual(imagePart.image, undefined, "Legacy nested image object must not be present");
    });

    await test("T4.2 ocrService.performOCR rejects unsupported MIME types and empty payloads", async () => {
      await assert.rejects(
        () => ocrService.performOCR("", "image/png"),
        /imageUrl is required/i
      );

      await assert.rejects(
        () => ocrService.performOCR("https://cdn.example.com/doc.pdf", "application/pdf"),
        /Unsupported image MIME type/i
      );

      axios.get = async () => ({
        data: Buffer.alloc(0),
        headers: { "content-type": "image/png" },
      });
      await assert.rejects(
        () => ocrService.performOCR("https://cdn.example.com/empty.png", "image/png"),
        /empty/i
      );
    });
  } finally {
    axios.get = origAxiosGet;
    providerRegistry.unregister(mockProviderId);
  }

  // ---------------------------------------------------------------------------
  // TASK 5: Diagram Agent Schema Compatibility
  // ---------------------------------------------------------------------------
  const origFacadeExecute = aiExecutionFacade.execute;
  try {
    await test("T5.1 DiagramResultSchema accepts all canonical types and normalizes legacy aliases", () => {
      for (const dt of CANONICAL_DIAGRAM_TYPES) {
        const parsed = DiagramResultSchema.parse({
          mermaidCode: "flowchart TD\nA-->B",
          diagramType: dt,
          title: "Test",
          description: "Desc",
        });
        assert.strictEqual(parsed.diagramType, dt);
      }

      const seq = DiagramResultSchema.parse({
        mermaidCode: "sequenceDiagram\nA->>B: hi",
        diagramType: "sequenceDiagram",
        title: "Seq",
        description: "Desc",
      });
      assert.strictEqual(seq.diagramType, "sequence");

      const er = DiagramResultSchema.parse({
        mermaidCode: "erDiagram\nUSER ||--o{ POST : writes",
        diagramType: "erDiagram",
        title: "ER",
        description: "Desc",
      });
      assert.strictEqual(er.diagramType, "er");

      const cls = DiagramResultSchema.parse({
        mermaidCode: "classDiagram\nClassA <|-- ClassB",
        diagramType: "classDiagram",
        title: "Class",
        description: "Desc",
      });
      assert.strictEqual(cls.diagramType, "class");

      assert.throws(() =>
        DiagramResultSchema.parse({
          mermaidCode: "pie\n\"A\": 50",
          diagramType: "pie",
          title: "Invalid",
          description: "Desc",
        })
      );
    });

    await test("T5.2 DiagramAgent.generate sends canonical prompt enum and rejects invalid request type", async () => {
      let capturedPrompt = "";
      const { promptRegistry } = require("../ai/prompt");
      aiExecutionFacade.execute = async (req) => {
        if (Array.isArray(req.messages)) {
          capturedPrompt = req.messages.map((m) => m.content).join("\n");
        } else if (req.promptName) {
          const def = await promptRegistry.get(req.promptName, req.promptVersion || "v1");
          capturedPrompt = `${def.system || ""}\n${def.user || ""}`;
        }
        const parsed = req.schema.parse({
          mermaidCode: "```mermaid\nsequenceDiagram\nClient->>API: POST\n```",
          diagramType: "sequenceDiagram",
          title: "API Flow",
          description: "Client to API sequence",
        });
        return { success: true, data: parsed };
      };

      const agent = new DiagramAgent();
      const result = await agent.generate({
        editorContent: "Client sends POST request to API server.",
        diagramType: "sequence",
      });

      assert(!capturedPrompt.includes("flowchart|sequenceDiagram|erDiagram|classDiagram"));
      assert(capturedPrompt.includes("flowchart | sequence | er | class | architecture"));
      assert.strictEqual(result.diagramType, "sequence");
      assert.strictEqual(result.mermaidCode, "sequenceDiagram\nClient->>API: POST");

      await assert.rejects(
        () => agent.generate({ editorContent: "test", diagramType: "pie" }),
        /Unsupported diagramType/i
      );
    });
  } finally {
    aiExecutionFacade.execute = origFacadeExecute;
  }

  console.log(`\n=== WP2 Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
