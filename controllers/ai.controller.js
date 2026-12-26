const express = require("express");
const { Controller } = require("../core");
const asyncHandler = require("../utils/asyncHandler");
const { formatSafeError, redactSensitiveText } = require("../utils/sanitizeError");
const { AuthMiddleware, AdminMiddleware, isAdminUser } = require("../middlewares/auth.middleware");
const {
  AI_INPUT_LIMITS,
  validateRequiredString,
  validateOptionalString,
  validateArrayBounds,
  validateAndNormalizeContentBrief,
  validateAndNormalizeContentIdea,
  isValidObjectId,
  verifyPostOwnership,
  getSafeErrorMessage,
} = require("../utils/aiInputValidation");
const { mediaSearchLimiter } = require("../middlewares/mediaRateLimit.middleware");
const {
  aiTextLimiter,
  aiContentStudioLimiter,
  aiImageGenLimiter,
} = require("../middlewares/aiRateLimit.middleware");
const { buildSearchQuery } = require("../services/imageSearch/searchQueryBuilder");
const { CreateArticlePlanningWorkflow, CreateArticleWorkflow, ArticleTranslationWorkflow, WriterAgent, diagramAgent, PublisherOrchestrator, PublisherCoverImageService, BrandVoiceService, InternalLinkAgent, aiFeatureRegistry, ideaGeneratorService, briefGeneratorService, contentInventoryService } = require("../ai");
const { outlineAgent, createExecutionContext } = require("../ai/agent");
const { aiConcurrencyLimiter } = require("../ai/execution");
const { providerRegistry } = require("../ai/provider");
const { getSelectableModelsStatus, validateSelectableModelId } = require("../ai/config/models");
const {
  workflowJobProcessor,
  toSafeJobStatusView,
} = require("../ai/workflow");
const { ContentOutlineSchema } = require("../ai/content-studio/schemas");
const { editArticle } = require("../ai/content-studio/article-editor");
const { AIJob } = require("../models");
const { ContentStructureService } = require("../ai/content/contentStructure.service");
const { PublisherPipelineWorkflow } = require("../ai/workflow/publisherPipeline.workflow");
const { aiImageGenerationOrchestratorService } = require("../services/aiImageGeneration.services");
const { aiImageEditingOrchestratorService } = require("../services/aiImageEditing.services");
const { imageSearchService } = require("../services/imageSearch.service");
const { imageGenerationService, ImageGenerationService } = require("../services/imageGeneration.service");
const { imageImportService } = require("../services/imageImport.service");
const { imageTextService } = require("../services/imageText.service");
const { visualClassifierService } = require("../ai/visual-intelligence/visualClassifier.service");
const { batchVisualService } = require("../services/batchVisual.service");
const { chartGeneratorService } = require("../services/chartGenerator.service");
const { aiCredentialsService, isValidCredentialProvider } = require("../services/aiCredentials.service");
const { visualAnalyticsService } = require("../services/visualAnalytics.service");
const { Post, PostTranslation, ArticleVersion } = require("../models");
const {
  stripHtmlToPlainText,
  calculateReadTime,
  normalizeSeoMetadata,
  sanitizeAiContext,
  normalizeHeroMetadata,
  sanitizeArticleHtml,
} = require("../utils/articleContract");
const mongoose = require("mongoose");
const { default: slugify } = require("slugify");
const fs = require("fs").promises;
const path = require("path");
const { marked } = require("marked");

// =============================================================================
//  AI CONTROLLER
//  controllers/ai.controller.js
//
//  API controller exposing editorial agent workflows.
//
//  Routes:
//  POST /ai/v1/planner           — triggers the article planning workflow.
//  POST /ai/v1/writer            — triggers the article writing/drafting workflow.
//  POST /ai/v1/writer/stream     — SSE streaming article writing.
//  POST /ai/v1/image/generate    — AI image generation → save to Media Library.
//  GET  /ai/v1/image/providers   — list available image generation providers.
//
//  Design Decisions:
//  - Strictly routes, validates, and responds. Contains zero AI model logic.
//  - Protected by AuthMiddleware.
// =============================================================================

class AIController extends Controller {
  _rootPath = "/ai/v1";
  _router = express.Router();

  constructor() {
    super();
    this.initController();
  }

  /**
   * POST /ai/v1/planner
   * Triggers the article outline planning workflow.
   */
  planArticle = asyncHandler(async (req, res) => {
    const { topic, audience, goal, tone, length, category } = req.body;

    // 1. Validate request parameters
    const validationErr =
      validateRequiredString(topic, "topic", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateRequiredString(audience, "audience", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateRequiredString(goal, "goal", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateRequiredString(tone, "tone", 100) ||
      validateRequiredString(length, "length", 100) ||
      validateRequiredString(category, "category", 120) ||
      validateOptionalString(req.body.userPreference, "userPreference", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    // 2. Resolve feature and execute planning workflow
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    const feature = aiFeatureRegistry.get("seo_outline");
    const workflow = new CreateArticlePlanningWorkflow();
    const result = await workflow.execute({
      topic: topic.trim(),
      audience: audience.trim(),
      goal: goal.trim(),
      tone: tone.trim(),
      length: length.trim(),
      category: category.trim(),
      language: validatedLocale,
    }, {
      ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
      ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
      context: {
        language: validatedLocale,
        userPreference: req.body.userPreference || "",
        userId: req.userInfo?._id?.toString(),
        featureId: feature.id,
        telemetryKey: feature.telemetryKey,
      }
    });

    // 3. Return JSON response
    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result,
    });
  });

  /**
   * POST /ai/v1/writer
   * Triggers the article writing and compilation workflow.
   */
  writeArticle = asyncHandler(async (req, res) => {
    const { plan, outline, brief, additionalInstructions } = req.body;

    const hasOutline = outline && typeof outline === "object" && !Array.isArray(outline);
    const hasPlan = plan && typeof plan === "object" && !Array.isArray(plan);

    // 1. Validate request parameters (accepts canonical ContentOutline or legacy PlannerOutline)
    if (!hasOutline && !hasPlan) {
      return res.status(400).json({ error: "outline or plan is required" });
    }
    const writeErr = hasOutline
      ? validateRequiredString(outline.title, "outline.title", AI_INPUT_LIMITS.SHORT_TEXT) ||
        validateArrayBounds(outline.sections, "outline.sections", { required: true, min: 1, max: 50 }) ||
        validateOptionalString(additionalInstructions, "additionalInstructions", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
        validateOptionalString(req.body.userPreference, "userPreference", AI_INPUT_LIMITS.MEDIUM_TEXT)
      : validateRequiredString(plan.title, "plan.title", AI_INPUT_LIMITS.SHORT_TEXT) ||
        validateArrayBounds(plan.outline, "plan.outline", { required: true, min: 1, max: 50 }) ||
        validateOptionalString(additionalInstructions, "additionalInstructions", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
        validateOptionalString(req.body.userPreference, "userPreference", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (writeErr) {
      return res.status(400).json({ error: writeErr });
    }

    // 2. Resolve feature and execute writing workflow
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    const modelCheck = validateSelectableModelId(req.body.model);
    if (!modelCheck.valid) {
      return res.status(400).json({ error: modelCheck.error });
    }

    const feature = aiFeatureRegistry.get("article_writer");
    const workflow = new CreateArticleWorkflow();
    const result = await workflow.execute({
      ...(hasOutline ? { outline } : { plan }),
      ...(brief && typeof brief === "object" ? { brief } : {}),
      additionalInstructions: additionalInstructions || "",
      language: validatedLocale,
    }, {
      ...(modelCheck.modelId ? { modelOverride: modelCheck.modelId } : {}),
      ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
      ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
      context: {
        language: validatedLocale,
        userPreference: req.body.userPreference || "",
        userId: req.userInfo?._id?.toString(),
        featureId: feature.id,
        telemetryKey: feature.telemetryKey,
      }
    });

    // 3. Return JSON response
    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result,
    });
  });


  /**
   * POST /ai/v1/writer/stream
   * Streams the generated article content as raw Markdown chunks.
   * Supports client connection close cancellation via AbortSignal.
   */
  streamArticle = asyncHandler(async (req, res) => {
    const { plan, outline, brief, additionalInstructions } = req.body;

    const hasOutline = outline && typeof outline === "object" && !Array.isArray(outline);
    const hasPlan = plan && typeof plan === "object" && !Array.isArray(plan);

    // 1. Validate request parameters (accepts canonical ContentOutline or legacy PlannerOutline)
    if (!hasOutline && !hasPlan) {
      return res.status(400).json({ error: "outline or plan is required" });
    }
    const writeErr = hasOutline
      ? validateRequiredString(outline.title, "outline.title", AI_INPUT_LIMITS.SHORT_TEXT) ||
        validateArrayBounds(outline.sections, "outline.sections", { required: true, min: 1, max: 50 }) ||
        validateOptionalString(additionalInstructions, "additionalInstructions", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
        validateOptionalString(req.body.userPreference, "userPreference", AI_INPUT_LIMITS.MEDIUM_TEXT)
      : validateRequiredString(plan.title, "plan.title", AI_INPUT_LIMITS.SHORT_TEXT) ||
        validateArrayBounds(plan.outline, "plan.outline", { required: true, min: 1, max: 50 }) ||
        validateOptionalString(additionalInstructions, "additionalInstructions", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
        validateOptionalString(req.body.userPreference, "userPreference", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (writeErr) {
      return res.status(400).json({ error: writeErr });
    }

    const abortController = new AbortController();

    // Bind connection close to abort signal for cooperative cancellation
    res.on("close", () => {
      if (!res.writableEnded) {
        console.log("[AIController] Client closed connection, aborting writing stream...");
        abortController.abort();
      }
    });

    // 2. Instantiate WriterAgent
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";
    const langLabel = validatedLocale === "vi" ? "Vietnamese (Tiếng Việt)" : "English";
    const agent = new WriterAgent();
    const userId = req.userInfo?._id?.toString();

    let sseStarted = false;
    const ensureSseHeaders = () => {
      if (sseStarted || res.headersSent) return;
      sseStarted = true;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
    };

    const streamModelCheck = validateSelectableModelId(req.body.model);
    if (!streamModelCheck.valid) {
      return res.status(400).json({ error: streamModelCheck.error });
    }

    let writtenBy = streamModelCheck.modelId;
    try {
      const stream = agent.executeStream({
        ...(hasOutline ? { outline } : { plan }),
        ...(brief && typeof brief === "object" ? { brief } : {}),
        additionalInstructions: `${additionalInstructions || ""}\n\nCRITICAL LANGUAGE REQUIREMENT: Write the ENTIRE article strictly in ${langLabel}. All section headings, paragraphs, bullet points, callouts, and explanations must strictly match ${langLabel}. Do NOT mix English and Vietnamese.`,
        language: validatedLocale,
      }, {
        promptVersionOverride: "v2", // Force text-only markdown prompt (writer.v2.md)
        maxTokensOverride: 8192, // High token output cap for full 15-section articles
        onModelFallback: (model) => {
          writtenBy = model; // The edit must not try the unavailable model again
          ensureSseHeaders();
          res.write(`data: ${JSON.stringify({ modelFallback: model })}\n\n`);
        },
        resumeOnBreak: true, // An overloaded provider must not cost the author the article
        ...(streamModelCheck.modelId ? { modelOverride: streamModelCheck.modelId } : {}),
        signal: abortController.signal,
        userId,
        ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
        ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
        context: {
          language: validatedLocale,
          userPreference: req.body.userPreference || "",
          userId,
        }
      });

      let markdown = "";
      for await (const chunk of stream) {
        ensureSseHeaders();
        markdown += chunk;
        res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
      }

      // The reader already has the full draft, so a failed or skipped edit costs nothing
      if (req.body.enableEditorPass === true && markdown.trim()) {
        res.write(`data: ${JSON.stringify({ stage: "editing" })}\n\n`);
        // Proxies close a connection that stays silent
        const keepAlive = setInterval(() => res.write(": editing\n\n"), 10_000);
        try {
          const { markdown: edited, ...summary } = await editArticle({
            markdown,
            title: hasOutline ? outline.title : plan.title,
            language: validatedLocale,
            authorInput: typeof brief?.authorInput === "string" ? brief.authorInput : undefined,
            fixedOpening: typeof outline?.opening === "string" ? outline.opening : undefined,
            model: writtenBy,
            userId,
            brandVoice: req.body.brandVoice,
            brandVoiceId: req.body.brandVoiceId,
            signal: abortController.signal,
          });
          res.write(`data: ${JSON.stringify({ edit: { ...summary, ...(summary.applied && { markdown: edited }) } })}\n\n`);
        } finally {
          clearInterval(keepAlive);
        }
      }

      ensureSseHeaders();
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (err) {
      if (err.name === "AbortError" || abortController.signal.aborted) {
        console.log("[AIController] Article writing successfully aborted by request signal.");
        if (!res.writableEnded) res.end();
        return;
      }
      console.error(`[AIController] Streaming failure encountered: ${formatSafeError(err)}`);

      // If SSE headers have NOT been sent yet, return a proper HTTP status (e.g., 429 ConcurrencyLimitError)
      if (!res.headersSent) {
        const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (typeof err?.retryAfterSeconds === "number" && err.retryAfterSeconds > 0) {
          res.setHeader("Retry-After", String(err.retryAfterSeconds));
        }
        return res.status(status).json({
          status: "error",
          ...(err?.code ? { code: err.code } : {}),
          error: getSafeErrorMessage(err, "Streaming failed"),
          ...(typeof err?.retryAfterSeconds === "number" ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
        });
      }

      if (!res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ error: getSafeErrorMessage(err, "Streaming failed") })}\n\n`);
          res.end();
        } catch {
          // Socket already closed
        }
      }
    }
  });

  /**
   * POST /ai/v1/translate
   * Translates an article between English and Vietnamese.
   * Preserves code blocks, headings, markdown tables, and media references.
   */
  translateArticle = asyncHandler(async (req, res) => {
    const {
      sourceLocale = "en",
      targetLocale = "vi",
      sourceTitle: rawSourceTitle,
      sourceContent: rawSourceContent,
      sourceDescription: rawSourceDescription,
      title,
      content,
      description,
      additionalInstructions = "",
    } = req.body;

    const sourceTitle = String(rawSourceTitle ?? title ?? "").trim();
    const sourceContent = String(rawSourceContent ?? content ?? "").trim();
    const sourceDescription = String(rawSourceDescription ?? description ?? "").trim();

    if (!sourceTitle) {
      return res.status(400).json({ error: "sourceTitle is required" });
    }
    if (!sourceContent) {
      return res.status(400).json({ error: "sourceContent is required" });
    }

    const validLocales = ["en", "vi"];
    const src = String(sourceLocale).toLowerCase().trim();
    const tgt = String(targetLocale).toLowerCase().trim();

    if (!validLocales.includes(src)) {
      return res.status(400).json({ error: `Invalid sourceLocale "${sourceLocale}". Must be "en" or "vi".` });
    }
    if (!validLocales.includes(tgt)) {
      return res.status(400).json({ error: `Invalid targetLocale "${targetLocale}". Must be "en" or "vi".` });
    }
    if (src === tgt) {
      return res.status(400).json({ error: "sourceLocale and targetLocale must be different." });
    }

    const feature = aiFeatureRegistry.get("article_translate");
    const workflow = new ArticleTranslationWorkflow();
    const userId = req.userInfo?._id?.toString();

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const result = await workflow.execute(
      {
        sourceLocale: src,
        targetLocale: tgt,
        sourceTitle: sourceTitle.trim(),
        sourceContent: sourceContent.trim(),
        sourceDescription: sourceDescription.trim(),
        additionalInstructions: additionalInstructions.trim(),
      },
      {
        ...(userId && { userId }),
        ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
        ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
        signal: abortController.signal,
        context: {
          language: tgt,
          ...(userId && { userId }),
          featureId: feature.id,
          telemetryKey: feature.telemetryKey,
        },
      }
    );

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: {
        ...result,
        sourceLocale: src,
        targetLocale: tgt,
      },
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  //  Image Generation
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * GET /ai/v1/image/providers
   * Returns metadata about all registered image generation providers.
   */
  getImageProviders = asyncHandler(async (req, res) => {
    const providers = aiImageGenerationOrchestratorService.getProviders();
    res.json({ status: "success", data: { providers } });
  });

  /**
   * POST /ai/v1/image/generate
   * Generate 1–4 images from a text prompt and save them to the Media Library.
   *
   * Body:
   *   prompt           string  (required)
   *   negativePrompt   string  (optional)
   *   aspectRatio      "1:1" | "16:9" | "9:16" | "4:3" | "3:4"  (default "1:1")
   *   style            "photorealistic" | "digital-art" | "illustration" |
   *                    "sketch" | "cinematic" | "minimalist"  (default "photorealistic")
   *   count            number 1–4 (default 1)
   *   providerId       string (optional — use specific provider)
   *   folderId         string (optional — save into a folder)
   */
  generateImage = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id;
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const {
      prompt,
      negativePrompt,
      aspectRatio,
      style,
      count,
      providerId,
      folderId,
    } = req.body || {};

    // Validate
    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({ error: "prompt is required" });
    }

    const validRatios = ["1:1", "16:9", "9:16", "4:3", "3:4"];
    if (aspectRatio && !validRatios.includes(aspectRatio)) {
      return res.status(400).json({
        error: `Invalid aspectRatio. Must be one of: ${validRatios.join(", ")}`
      });
    }

    const validStyles = ["photorealistic", "digital-art", "illustration", "sketch", "cinematic", "minimalist"];
    if (style && !validStyles.includes(style)) {
      return res.status(400).json({
        error: `Invalid style. Must be one of: ${validStyles.join(", ")}`
      });
    }

    const safeCount = Math.min(Math.max(1, parseInt(count) || 1), 4);

    const result = await aiImageGenerationOrchestratorService.generateAndSave(
      userId,
      {
        prompt: String(prompt).trim(),
        negativePrompt: negativePrompt ? String(negativePrompt).trim() : undefined,
        aspectRatio: aspectRatio || "1:1",
        style: style || "photorealistic",
        count: safeCount,
        providerId: providerId || undefined,
        folderId: folderId || null,
      }
    );

    res.json({
      status: "success",
      data: {
        assets: result.assets,
        providerId: result.providerId,
        revisedPrompts: result.revisedPrompts,
        count: result.assets.length,
      },
    });
  });

  /**
   * POST /ai/v1/image/edit
   * Edit an existing Media Library image and save the result as a NEW asset.
   *
   * Body:
   *   sourceMediaId  string  (required) — ID of the MediaAsset to edit
   *   operation      string  (required) — one of: remove-background | upscale |
   *                          crop | expand | replace-object | change-style
   *
   *   // Operation-specific fields:
   *   factor         2 | 4                    (upscale)
   *   left,top,width,height  number           (crop, pixels)
   *   direction      top|right|bottom|left|all (expand)
   *   fillPrompt     string                   (expand — optional)
   *   pixels         number                   (expand — default 256)
   *   targetDescription     string            (replace-object)
   *   replacementDescription string           (replace-object)
   *   preset         string                   (change-style)
   *   customPrompt   string                   (change-style — optional)
   */
  editImage = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id;
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const { sourceMediaId, operation, ...rest } = req.body || {};

    if (!sourceMediaId || !String(sourceMediaId).trim()) {
      return res.status(400).json({ error: "sourceMediaId is required" });
    }

    const validOps = ["remove-background", "upscale", "crop", "expand", "replace-object", "change-style"];
    if (!operation || !validOps.includes(operation)) {
      return res.status(400).json({
        error: `operation must be one of: ${validOps.join(", ")}`
      });
    }

    // Build discriminated-union params
    let params;
    switch (operation) {
      case "remove-background":
        params = { operation };
        break;
      case "upscale": {
        const factor = parseInt(rest.factor) || 2;
        if (factor !== 2 && factor !== 4) {
          return res.status(400).json({ error: "upscale factor must be 2 or 4" });
        }
        params = { operation, factor };
        break;
      }
      case "crop": {
        const { left, top, width, height } = rest;
        if ([left, top, width, height].some(v => v === undefined || v === null || isNaN(Number(v)))) {
          return res.status(400).json({ error: "crop requires: left, top, width, height (numbers)" });
        }
        params = { operation, left: Number(left), top: Number(top), width: Number(width), height: Number(height) };
        break;
      }
      case "expand": {
        const validDirs = ["top", "right", "bottom", "left", "all"];
        const direction = rest.direction || "all";
        if (!validDirs.includes(direction)) {
          return res.status(400).json({ error: `expand direction must be one of: ${validDirs.join(", ")}` });
        }
        params = {
          operation,
          direction,
          fillPrompt: rest.fillPrompt || undefined,
          pixels: rest.pixels ? Number(rest.pixels) : 256,
        };
        break;
      }
      case "replace-object": {
        if (!rest.targetDescription?.trim() || !rest.replacementDescription?.trim()) {
          return res.status(400).json({ error: "replace-object requires: targetDescription, replacementDescription" });
        }
        params = {
          operation,
          targetDescription: String(rest.targetDescription).trim(),
          replacementDescription: String(rest.replacementDescription).trim(),
        };
        break;
      }
      case "change-style": {
        const validPresets = ["oil-painting","watercolor","anime","sketch","pixel-art","3d-render","vintage-photo","neon-cyberpunk"];
        if (!rest.preset || !validPresets.includes(rest.preset)) {
          return res.status(400).json({ error: `change-style preset must be one of: ${validPresets.join(", ")}` });
        }
        params = {
          operation,
          preset: rest.preset,
          customPrompt: rest.customPrompt || undefined,
        };
        break;
      }
    }

    const result = await aiImageEditingOrchestratorService.editAndSave(
      userId,
      { sourceMediaId: String(sourceMediaId).trim(), params }
    );

    res.json({
      status: "success",
      data: {
        asset: result.asset,
        operation: result.operation,
        summary: result.summary,
        sourceMediaId: result.sourceMediaId,
      },
    });
  });

  /**
   * POST /ai/v1/diagram/generate
   * Generates a Mermaid diagram from editor content.
   *
   * Body:
   *   editorContent           string  (required)
   *   diagramType             string  (required) — flowchart | sequence | er | class | architecture | auto
   *   additionalInstructions  string  (optional)
   */
  generateDiagram = asyncHandler(async (req, res) => {
    const { editorContent, diagramType, additionalInstructions } = req.body;

    if (!editorContent || !editorContent.trim()) {
      return res.status(400).json({ error: "editorContent is required" });
    }

    const validTypes = ["flowchart", "sequence", "er", "class", "architecture", "auto"];
    if (!diagramType || !validTypes.includes(diagramType)) {
      return res.status(400).json({
        error: `diagramType must be one of: ${validTypes.join(", ")}`
      });
    }

    const result = await diagramAgent.generate({
      editorContent,
      diagramType,
      additionalInstructions,
      userId: req.userInfo?._id?.toString(),
    });

    res.json({
      status: "success",
      data: result
    });
  });

  /**
   * GET /ai/v1/telemetry
   * Aggregates AI system stats from recent bounded tail of ai.log (Admin only).
   */
  getTelemetry = asyncHandler(async (req, res) => {
    const defaultDir = process.env.LOG_DIR
      ? path.resolve(process.env.LOG_DIR)
      : path.resolve(__dirname, "../logs");
    const logPath = path.join(defaultDir, "ai.log");

    let totalRequests = 0;
    let successfulRequests = 0;
    let failedRequests = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let totalDuration = 0;
    const recentRequests = [];

    try {
      const stat = await fs.stat(logPath);
      const maxReadBytes = 1024 * 1024; // Cap read at 1 MB tail to prevent OOM
      const startOffset = Math.max(0, stat.size - maxReadBytes);
      const readLen = stat.size - startOffset;

      let content = "";
      if (readLen > 0) {
        const handle = await fs.open(logPath, "r");
        try {
          const buffer = Buffer.alloc(readLen);
          await handle.read(buffer, 0, readLen, startOffset);
          content = buffer.toString("utf-8");
          if (startOffset > 0) {
            const firstNewline = content.indexOf("\n");
            content = firstNewline !== -1 ? content.slice(firstNewline + 1) : "";
          }
        } finally {
          await handle.close();
        }
      }
      const lines = content.split("\n").filter(line => line.trim());
      
      lines.forEach((line) => {
        try {
          const entry = JSON.parse(line);
          totalRequests++;
          if (entry.success) {
            successfulRequests++;
          } else {
            failedRequests++;
          }
          
          if (entry.tokenUsage) {
            totalTokens += (entry.tokenUsage.totalTokens || 0);
          }
          
          totalCost += (entry.estimatedCost || 0);
          totalDuration += (entry.executionTimeMs || 0);
          
          recentRequests.push({
            id: entry.id,
            timestamp: entry.timestamp,
            model: entry.model,
            success: entry.success,
            durationMs: entry.executionTimeMs,
            cost: entry.estimatedCost,
            promptName: entry.promptName,
            error: entry.error ? redactSensitiveText(String(entry.error.message || "")) : null,
          });
        } catch (parseErr) {
          // ignore malformed log lines
        }
      });
    } catch (err) {
      if (err.code !== "ENOENT") {
        return res.status(500).json({ error: "Failed to read telemetry log." });
      }
    }

    const averageDuration = totalRequests > 0 ? Math.round(totalDuration / totalRequests) : 0;
    const errorRate = totalRequests > 0 ? Number(((failedRequests / totalRequests) * 100).toFixed(1)) : 0;

    // Non-fatal operational snapshot (active workflows, concurrency, provider readiness, AIJob state counts)
    const operational = {
      providers: [],
      activeWorkflows: { activeCount: 0, shuttingDown: false },
      concurrency: { globalActive: 0, byWorkload: {} },
      jobs: null,
    };
    try {
      operational.providers = providerRegistry.list();
      const wfStats = workflowJobProcessor.getOperationalStats();
      operational.activeWorkflows = {
        activeCount: wfStats.activeCount,
        shuttingDown: wfStats.shuttingDown,
      };
      const concSnap = aiConcurrencyLimiter.getSnapshot();
      operational.concurrency = {
        globalActive: concSnap.globalActive,
        byWorkload: concSnap.byWorkload,
      };
      if (mongoose.connection.readyState === 1) {
        const leaseCutoff = new Date(Date.now() - 5 * 60 * 1000);
        const [statusAgg, expiredLeases] = await Promise.all([
          AIJob.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).option({
            maxTimeMS: 3000,
          }),
          AIJob.countDocuments({
            status: "processing",
            lockedAt: { $lte: leaseCutoff },
          }).maxTimeMS(3000),
        ]);
        const byStatus = {};
        for (const row of statusAgg || []) {
          if (row && row._id) byStatus[row._id] = row.count;
        }
        operational.jobs = { byStatus, expiredLeases };
      }
    } catch {
      // Operational snapshot is strictly best-effort and never breaks telemetry response
    }

    res.json({
      status: "success",
      data: {
        metrics: {
          totalRequests,
          successfulRequests,
          failedRequests,
          errorRate,
          totalTokens,
          totalCost: Number(totalCost.toFixed(4)),
          averageDuration,
        },
        recentRequests: recentRequests.reverse().slice(0, 10), // return last 10 requests
        operational,
      }
    });
  });

  /**
   * POST /ai/v1/enhance
   * Triggers the AI content enhancement pipeline.
   */
  enhanceContent = asyncHandler(async (req, res) => {
    const { _id: userId } = req.userInfo;
    const { markdown, options } = req.body || {};

    const markdownErr = validateRequiredString(markdown, "markdown", AI_INPUT_LIMITS.DOCUMENT_TEXT);
    if (markdownErr) {
      return res.status(400).json({ error: markdownErr });
    }

    if (options?.postId) {
      const ownership = await verifyPostOwnership(options.postId, userId);
      if (!ownership.ok) {
        return res.status(ownership.status).json({ error: ownership.error });
      }
    }

    const feature = aiFeatureRegistry.get("content_enhancement");
    const { enhancementPipeline } = require("../services");
    const result = await enhancementPipeline.execute(userId, markdown, options);

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result,
    });
  });

  /**
   * POST /ai/v1/enhance-images
   * Triggers the AI Image Enhancement Pipeline specifically for image review modal.
   */
  enhanceImages = asyncHandler(async (req, res) => {
    const { _id: userId } = req.userInfo;
    const { markdown, title, maxImages } = req.body;

    if (!markdown || !markdown.trim()) {
      return res.status(400).json({ error: "markdown content is required" });
    }

    const feature = aiFeatureRegistry.get("image_enhancement");
    const { enhancementPipeline } = require("../services");
    const result = await enhancementPipeline.execute(userId, markdown, {
      title,
      maxImages: maxImages || 4,
      enableImageEnhancement: true,
    });

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: {
        enhancedMarkdown: result.enhancedMarkdown,
        insertedAssets: result.insertedAssets || result.insertedImages || [],
        unresolvedImages: result.unresolvedImages || [],
        statistics: result.statistics || {},
        warnings: result.warnings || [],
        executionTimeMs: result.executionTimeMs,
      },
    });
  });

  /**
   * POST /ai/v1/structure
   * Converts Markdown and Growth Results into structured ArticleBlock[].
   */
  structureArticle = asyncHandler(async (req, res) => {
    const { markdown, growthResults } = req.body;

    const feature = aiFeatureRegistry.get("content_structure");
    const result = ContentStructureService.buildArticleStructure({
      markdown: markdown || "",
      growthResults: growthResults || null,
    });

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result,
    });
  });

  /**
   * POST /ai/v1/publisher/generate
   * Full server-side Publish-by-AI pipeline:
   *   Planner → Writer (non-streaming) → ContentStructure → SEO derivation.
   * Returns a ready-to-use PublisherResponse (title, slug, blocks, SEO, tags).
   */
  publisherGenerate = asyncHandler(async (req, res) => {
    const {
      topic,
      audience,
      goal,
      tone,
      length,
      category,
      additionalInstructions,
      brandVoice,
      brandVoiceId,
      language,
      locale,
    } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

    const verifiedUserId = req.userInfo?._id?.toString();
    const targetLocale = (language || locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    // Validate/authorize explicit BrandVoice upfront so cross-user/invalid profiles fail closed
    const resolvedBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: verifiedUserId,
      brandVoice,
      brandVoiceId,
    });

    const feature = aiFeatureRegistry.get("publish_by_ai");
    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const workflow = new PublisherPipelineWorkflow();
    const result = await workflow.execute(
      {
        topic: topic.trim(),
        audience: audience || "developers",
        goal: goal || "educate",
        tone: tone || "informative",
        length: length || "medium",
        category: category || "general",
        additionalInstructions: additionalInstructions || "",
        language: validatedLocale,
        userId: verifiedUserId,
        featureId: feature.id,
        ...(resolvedBrandVoice !== undefined && { brandVoice: resolvedBrandVoice }),
      },
      abortController.signal
    );

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result,
    });
  });


  /**
   * POST /ai/v1/publisher
   * Multi-agent Publisher Orchestrator endpoint:
   * State Machine: IDLE → PLANNING → WRITING → SEO → VALIDATING → DONE
   */
  publishMultiAgent = asyncHandler(async (req, res) => {
    const {
      topic,
      audience,
      additionalInstructions,
      coverSource,
      brandVoice,
      brandVoiceId,
      language,
      locale,
    } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

    const verifiedUserId = req.userInfo?._id?.toString();
    const targetLocale = (language || locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    const resolvedBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: verifiedUserId,
      brandVoice,
      brandVoiceId,
    });

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const orchestrator = new PublisherOrchestrator();
    const resultContext = await orchestrator.execute(
      {
        topic: topic.trim(),
        audience: audience || "developers",
        additionalInstructions: additionalInstructions || "",
        userId: verifiedUserId,
        locale: validatedLocale,
        coverSource: coverSource || "internet",
        ...(resolvedBrandVoice !== undefined && { brandVoice: resolvedBrandVoice }),
      },
      abortController.signal
    );

    if (resultContext.state === "FAILED") {
      return res.status(422).json({
        status: "failed",
        error: resultContext.error,
        data: resultContext,
      });
    }

    res.json({
      status: "success",
      data: {
        title: resultContext.plan?.title || "",
        slug: resultContext.seo?.slug || "",
        description: resultContext.seo?.metaDescription || "",
        category: resultContext.seo?.category || "general",
        tags: resultContext.seo?.tags || [],
        blocks: resultContext.writerOutput?.blocks || [],
        markdown: resultContext.writerOutput?.rawMarkdown || "",
        coverImage: resultContext.coverImage || null,
        validation: resultContext.validation,
        state: resultContext.state,
      },
    });
  });

  /**
   * POST /ai/v1/publisher/cover-image
   * Regenerates AI Cover Image:
   *   1. ImageAgent creates prompt
   *   2. Generates image
   *   3. Uploads Cloudinary
   *   4. Saves to Media Library schema
   */
  regeneratePublisherCoverImage = asyncHandler(async (req, res) => {
    const { _id: userId } = req.userInfo;
    const { title, keywords, customPrompt, source } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ error: "title is required" });
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const service = new PublisherCoverImageService();
    let coverImage;
    try {
      coverImage = await service.generateAndSaveCoverImage(
        {
          title: title.trim(),
          keywords: keywords || [],
          customPrompt: customPrompt || "",
          userId: userId ? userId.toString() : undefined,
          source: source || (customPrompt ? "ai" : "ai"),
        },
        abortController.signal
      );
    } catch (err) {
      if (err.name === "ImageGenerationUnavailableError") {
        return res.status(err.status).json({ error: err.message, message: err.message, code: err.code });
      }
      throw err;
    }

    res.json({
      status: "success",
      data: coverImage,
    });
  });

  /**
   * POST /ai/v1/publisher/one-click
   * One-Click Autonomous Publisher pipeline:
   *   1. Planner (Outline & Intent)
   *   2. Writer (Markdown & Blocks-v1)
   *   3. SEO (Slug & Meta)
   *   4. Cover Image (Cloudinary & Media)
   *   5. Validator (Audit)
   *   6. Save MongoDB Draft
   * Returns { draftId: post._id, title, slug }
   */
  oneClickPublish = asyncHandler(async (req, res) => {
    const { _id: userId } = req.userInfo;
    const { topic, audience, tone, length, additionalInstructions, coverSource, brandVoice, brandVoiceId } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

    // Validate/authorize explicit BrandVoice upfront so invalid/unauthorized profiles return 400/403/404
    const resolvedBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: userId ? userId.toString() : undefined,
      brandVoice,
      brandVoiceId,
    });

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const orchestrator = new PublisherOrchestrator();
    const resultContext = await orchestrator.execute(
      {
        topic: topic.trim(),
        audience: audience || "developers",
        additionalInstructions: additionalInstructions || "",
        userId: userId ? userId.toString() : undefined,
        coverSource: coverSource || "internet",
        ...(resolvedBrandVoice !== undefined && { brandVoice: resolvedBrandVoice }),
      },
      abortController.signal
    );

    if (resultContext.state === "FAILED") {
      return res.status(422).json({
        status: "failed",
        error: resultContext.error,
        data: resultContext,
      });
    }

    // Save Draft Post in MongoDB
    const postTitle = resultContext.plan?.title || topic.trim();
    let rawSlug = resultContext.seo?.slug || (slugify ? slugify(postTitle, { lower: true, strict: true }) : postTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    let postSlug = rawSlug.replace(/^-+|-+$/g, "") || `post-${Date.now()}`;
    
    // Ensure slug uniqueness
    const existingPost = await Post.findOne({ slug: postSlug });
    if (existingPost) {
      postSlug = `${postSlug}-${Date.now().toString(36)}`;
    }

    const rawMarkdown = resultContext.writerOutput?.rawMarkdown || "";

    const postId = new mongoose.Types.ObjectId();
    const blocks = resultContext.writerOutput?.blocks || [];
    const targetLocale = ["en", "vi"].includes(req.body?.language)
      ? req.body.language
      : ["en", "vi"].includes(req.body?.locale)
      ? req.body.locale
      : "en";

    // Clean up headings in markdown before parsing to HTML
    let cleanedMarkdown = rawMarkdown
      .replace(/\r\n/g, "\n")
      .replace(/([^\n#])\n?(#{1,6}\s+[^\n]+)/g, "$1\n\n$2")
      .replace(/^(#{1,6}\s+[^\n]+)\n([^\n#])/gm, "$1\n\n$2")
      .replace(/^(#{1,6})\s+(?:#{1,6}\s+)+/gm, "$1 ")
      .trim();

    const initialHtml = cleanedMarkdown
      ? sanitizeArticleHtml(marked.parse(cleanedMarkdown))
      : "";
    const cleanText = stripHtmlToPlainText(initialHtml || cleanedMarkdown);
    const readtime = calculateReadTime(cleanText);
    const description = (resultContext.seo?.metaDescription || "").trim();

    const rawCoverInput = resultContext.coverImage?._id
      ? resultContext.coverImage
      : resultContext.coverImage?.url || undefined;
    const heroMeta = normalizeHeroMetadata(undefined, rawCoverInput, postTitle);
    const seoMeta = normalizeSeoMetadata(resultContext.seo, description);
    const safeAiContext = sanitizeAiContext({
      plannerOutput: resultContext.plan,
      writerOutput: {
        wordCount: resultContext.writerOutput?.wordCount,
        estimatedReadingTime: readtime,
      },
      generation: {
        generatedAt: new Date().toISOString(),
      },
    });

    // Create immutable initial ArticleVersion with source = ai
    const initialVersion = await ArticleVersion.create({
      articleId: postId,
      locale: targetLocale,
      version: "1.0",
      markdown: rawMarkdown,
      html: initialHtml,
      blocks,
      changelog: req.body.changelog || "Initial AI generation via Autonomous Publisher Pipeline",
      createdBy: userId,
      source: "ai",
      createdAt: new Date(),
    });

    // Human-in-the-loop invariant: AI-generated content must NEVER auto-publish
    let draftPost;
    try {
      draftPost = await Post.create({
        _id: postId,
        title: postTitle,
        slug: postSlug,
        description,
        content: initialHtml,
        markdown: rawMarkdown,
        text: cleanText,
        readtime,
        blocks,
        contentVersion: "blocks-v1",
        published: false,
        del_flag: 0,
        author: userId,
        image: heroMeta.mediaObjectId || undefined,
        ...(heroMeta.heroObj ? { hero: heroMeta.heroObj } : {}),
        ...(seoMeta ? { seo: seoMeta } : {}),
        ...(safeAiContext ? { aiContext: safeAiContext } : {}),
        currentVersionId: initialVersion._id,
        latestVersion: "1.0",
        defaultLocale: targetLocale,
        availableLocales: [targetLocale],
      });

      await PostTranslation.findOneAndUpdate(
        { postId: draftPost._id, locale: targetLocale },
        {
          $set: {
            postId: draftPost._id,
            locale: targetLocale,
            title: postTitle,
            slug: postSlug,
            description,
            content: initialHtml,
            markdown: rawMarkdown,
            text: cleanText,
            readtime,
            blocks,
            contentVersion: "blocks-v1",
            ...(heroMeta.heroObj ? { hero: heroMeta.heroObj } : {}),
            ...(seoMeta ? { seo: seoMeta } : {}),
            ...(safeAiContext ? { aiContext: safeAiContext } : {}),
            currentVersionId: initialVersion._id,
            published: false,
            publishedAt: null,
          },
        },
        { upsert: true, returnDocument: "after" }
      );
    } catch (persistErr) {
      await ArticleVersion.findByIdAndDelete(initialVersion._id).catch(() => {});
      if (draftPost?._id) {
        await Post.findByIdAndDelete(draftPost._id).catch(() => {});
      }
      throw persistErr;
    }

    res.json({
      status: "success",
      data: {
        draftId: draftPost._id.toString(),
        title: draftPost.title,
        slug: draftPost.slug,
        description: draftPost.description,
        blocks: draftPost.blocks,
        markdown: rawMarkdown,
        coverImage: resultContext.coverImage,
        hero: draftPost.hero,
        seo: draftPost.seo,
        published: false,
        locale: targetLocale,
        version: "1.0",
        versionId: initialVersion._id.toString(),
        state: "DONE",
      },
    });
  });

  /**
   * GET /ai/v1/brand-voice
   * Returns list of user brand voice profiles + system default.
   */
  getBrandVoices = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id?.toString();
    const service = new BrandVoiceService();
    const profiles = await service.getProfiles(userId);

    res.json({
      status: "success",
      data: profiles,
    });
  });

  /**
   * POST /ai/v1/brand-voice
   * Creates a new custom brand voice profile for user.
   */
  createBrandVoice = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id?.toString();
    const { name, tone, emoji, language, codeStyle } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: "name is required" });
    }

    const service = new BrandVoiceService();
    const profile = await service.createProfile(userId, {
      name: name.trim(),
      tone: tone || "Friendly Senior Engineer",
      emoji: emoji || "low",
      language: language || "Vietnamese",
      codeStyle: codeStyle || "TypeScript",
    });

    res.json({
      status: "success",
      data: profile,
    });
  });

  /**
   * DELETE /ai/v1/brand-voice/:id
   * Deletes a user custom brand voice profile.
   */
  deleteBrandVoice = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id?.toString();
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ error: "Invalid brand voice id" });
    }

    const service = new BrandVoiceService();
    const deleted = await service.deleteProfile(userId, id);

    if (!deleted) {
      return res.status(404).json({ error: "Brand voice profile not found" });
    }

    res.json({
      status: "success",
      data: { deleted, id },
    });
  });

  /**
   * POST /ai/v1/internal-link
   * Automatically searches MongoDB for related published posts and contextually inserts internal links.
   */
  processInternalLinks = asyncHandler(async (req, res) => {
    const { blocks, currentPostId } = req.body || {};

    const blocksErr = validateArrayBounds(blocks, "blocks", {
      required: true,
      min: 1,
      max: AI_INPUT_LIMITS.MAX_ARRAY_ITEMS,
    });
    if (blocksErr) {
      return res.status(400).json({ error: blocksErr });
    }

    if (currentPostId) {
      const ownership = await verifyPostOwnership(currentPostId, req.userInfo?._id);
      if (!ownership.ok) {
        return res.status(ownership.status).json({ error: ownership.error });
      }
    }

    const feature = aiFeatureRegistry.get("internal_links");
    const agent = new InternalLinkAgent();
    const result = await agent.execute(
      {
        blocks,
        currentPostId,
      },
      {
        userId: req.userInfo?._id?.toString(),
      }
    );

    res.json({
      status: "success",
      feature: {
        id: feature.id,
        name: feature.name,
        category: feature.category,
        telemetryKey: feature.telemetryKey,
        estimatedCreditCost: feature.estimatedCreditCost,
      },
      data: result.data,
    });
  });

  /**
   * GET /ai/v1/features
   * Returns all registered AI capabilities or filtered by ?category=
   */
  getFeatures = asyncHandler(async (req, res) => {
    const { category } = req.query;
    const features = category
      ? aiFeatureRegistry.getByCategory(category)
      : aiFeatureRegistry.getAll();
    res.json({
      status: "success",
      total: features.length,
      data: features,
    });
  });

  /**
   * GET /ai/v1/features/:id
   * Returns detailed definition of a specific AI feature by canonical ID or alias.
   */
  getFeatureById = asyncHandler(async (req, res) => {
    const { id } = req.params;
    try {
      const feature = aiFeatureRegistry.resolve(id);
      res.json({
        status: "success",
        data: feature,
      });
    } catch (err) {
      res.status(404).json({
        error: `AI Feature "${id}" not found.`,
      });
    }
  });

  /**
   * POST /ai/v1/images/search
   * POST /ai/images/search
   * Unified image search across user Asset Library and technical stock.
   */
  searchImages = asyncHandler(async (req, res) => {
    const { query, limit, page, orientation, visualSuggestionId, context } = req.body;

    // 1. Validate & normalize orientation
    let validOrientation = undefined;
    if (orientation) {
      const lowerOrientation = String(orientation).toLowerCase().trim();
      if (["landscape", "portrait", "square"].includes(lowerOrientation)) {
        validOrientation = lowerOrientation;
      } else {
        return res.status(400).json({
          error: "Invalid orientation. Must be one of: 'landscape', 'portrait', 'square'",
        });
      }
    }

    // 2. Validate & normalize limit & page
    const parsedLimit = Math.min(30, Math.max(1, parseInt(limit, 10) || 12));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);

    // 3. Resolve or construct query
    let rawQuery = typeof query === "string" ? query.trim() : "";
    if (!rawQuery && (visualSuggestionId || context)) {
      rawQuery = buildSearchQuery({
        query: rawQuery,
        searchQuery: context?.searchQuery,
        imagePrompt: context?.imagePrompt,
        heading: context?.heading,
        articleTitle: context?.articleTitle,
        sectionContent: context?.sectionContent,
        visualType: context?.visualType,
        visualSuggestionId,
      });
    }

    if (!rawQuery) {
      return res.status(400).json({
        error: "query or valid visual suggestion context is required",
      });
    }

    // Sanitize query to prevent log injection or abuse (cap at 200 chars)
    const cleanQuery = rawQuery.slice(0, 200);
    const userId = req.userInfo?._id;

    // 4. Execute search with error boundary
    try {
      const results = await imageSearchService.searchImages({
        query: cleanQuery,
        limit: parsedLimit,
        page: parsedPage,
        orientation: validOrientation,
        userId,
        visualSuggestionId,
        context,
      });

      res.json({
        status: "success",
        query: cleanQuery,
        page: parsedPage,
        limit: parsedLimit,
        total: results.length,
        data: results,
      });
    } catch (err) {
      // Safe error logging: do not log secrets or sensitive article content
      console.error("[AIController] searchImages error:", err?.message);
      res.json({
        status: "success",
        query: cleanQuery,
        page: parsedPage,
        limit: parsedLimit,
        total: 0,
        data: [],
      });
    }
  });

  /**
   * POST /ai/v1/images/batch-search
   * POST /ai/images/batch-search
   * Searches for images across multiple visual suggestions with bounded concurrency (2)
   * and cross-suggestion query deduplication.
   */
  batchSearchImages = asyncHandler(async (req, res) => {
    const { suggestions, limit = 6, orientation = "landscape" } = req.body;

    if (!Array.isArray(suggestions) || suggestions.length === 0) {
      return res.status(400).json({ error: "suggestions array is required" });
    }

    const cappedSuggestions = suggestions.slice(0, 30);
    const userId = req.userInfo?._id?.toString() || req.user?._id?.toString();

    const result = await imageSearchService.batchSearchImages(cappedSuggestions, {
      userId,
      limitPerSuggestion: Math.min(12, Math.max(1, Number(limit) || 6)),
      orientation: ["landscape", "portrait", "square"].includes(orientation) ? orientation : "landscape",
      concurrency: 2,
    });

    res.json({
      status: "success",
      ...result,
    });
  });

  /**
   * POST /ai/v1/images/import
   * POST /ai/images/import
   * Downloads a stock image from an allowed external provider, uploads to Cloudinary,
   * deduplicates by sourceUrl and file hash, and persists an Asset record.
   * Returns the saved Asset so the editor can reference an Asset ID.
   */
  importStockImage = asyncHandler(async (req, res) => {
    const {
      url,
      thumbnailUrl,
      title,
      alt,
      author,
      license,
      attributionUrl,
      sourceProvider,
      sourceUrl,
      searchQuery,
    } = req.body;

    if (!url || typeof url !== "string" || !url.trim()) {
      return res.status(400).json({ error: "url is required" });
    }

    const userId = req.userInfo?._id?.toString();
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    // Validate URL before any processing
    const urlCheck = imageImportService.validateUrl(url.trim());
    if (!urlCheck.valid) {
      return res.status(400).json({ error: urlCheck.reason || "URL not allowed" });
    }

    try {
      const asset = await imageImportService.importFromExternalUrl({
        url: url.trim(),
        thumbnailUrl: thumbnailUrl ? thumbnailUrl.trim() : undefined,
        title: title ? String(title).trim() : undefined,
        alt: alt ? String(alt).trim() : undefined,
        author: author ? String(author).trim() : undefined,
        license: license ? String(license).trim() : undefined,
        attributionUrl: attributionUrl ? String(attributionUrl).trim() : undefined,
        sourceProvider: sourceProvider ? String(sourceProvider).trim() : undefined,
        sourceUrl: sourceUrl ? String(sourceUrl).trim() : url.trim(),
        searchQuery: searchQuery ? String(searchQuery).trim() : undefined,
        userId,
      });

      return res.json({
        status: "success",
        isExisting: asset.isExisting || false,
        isExternalReference: asset.isExternalReference || false,
        data: asset,
      });
    } catch (importErr) {
      console.warn("[AIController] importStockImage fallback to external reference:", importErr.message);
      return res.json({
        status: "success",
        isExisting: false,
        isExternalReference: true,
        data: {
          _id: "ext_" + Date.now(),
          url: url.trim(),
          thumbnailUrl: thumbnailUrl ? thumbnailUrl.trim() : url.trim(),
          alt: alt ? String(alt).trim() : title || "Stock Photo",
          source: "stock",
          sourceProvider: sourceProvider || "unsplash",
          sourceUrl: sourceUrl || url.trim(),
          author: author || "Photographer",
          license: license || "unsplash",
          attributionUrl: attributionUrl || url.trim(),
          isExternalReference: true,
          assetType: "external_reference",
        },
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/ideas
   * POST /api/ai/content-studio/ideas
   * Generates 5-20 diverse, structured content ideas for a given topic & goal.
   */
  generateContentStudioIdeas = asyncHandler(async (req, res) => {
    const { topic, contentGoal, numberOfIdeas, existingCategories } = req.body || {};

    const validationErr =
      validateRequiredString(topic, "topic", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateOptionalString(contentGoal, "contentGoal", 100) ||
      validateArrayBounds(existingCategories, "existingCategories", { max: AI_INPUT_LIMITS.MAX_ARRAY_ITEMS });
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    const parsedCount = numberOfIdeas !== undefined ? Number(numberOfIdeas) : 10;
    if (!Number.isFinite(parsedCount) || parsedCount < 1 || parsedCount > AI_INPUT_LIMITS.MAX_IDEAS) {
      return res.status(400).json({
        error: `numberOfIdeas must be a number between 1 and ${AI_INPUT_LIMITS.MAX_IDEAS}`,
      });
    }

    const userId = req.userInfo?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    try {
      const result = await ideaGeneratorService.generate(
        {
          topic: topic.trim(),
          contentGoal: contentGoal || "seo",
          numberOfIdeas: Math.floor(parsedCount),
          existingCategories: Array.isArray(existingCategories) ? existingCategories : undefined,
          language: validatedLocale,
        },
        {
          userId,
          ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
          ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
        }
      );

      res.json({
        status: "success",
        ideas: result.ideas,
        intelligence: result.intelligence,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioIdeas error: ${formatSafeError(error)}`);
      const rawResumeStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status = typeof rawResumeStatus === "number" && rawResumeStatus >= 400 && rawResumeStatus < 600 ? rawResumeStatus : 500;
      if (typeof error?.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      res.status(status).json({
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Failed to generate content ideas"),
        ...(typeof error?.retryAfterSeconds === "number" ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/intelligence
   * POST /api/ai/content-studio/intelligence
   * Inspects OpenIdear's existing content inventory and returns Content Intelligence.
   */
  getContentStudioIntelligence = asyncHandler(async (req, res) => {
    const { topic } = req.body || {};

    const topicErr = validateRequiredString(topic, "topic", AI_INPUT_LIMITS.SHORT_TEXT);
    if (topicErr) {
      return res.status(400).json({ error: topicErr });
    }

    try {
      const inspection = await contentInventoryService.inspectInventory(topic.trim(), {
        userId: req.userInfo?._id?.toString(),
      });

      res.json({
        status: "success",
        topic: inspection.topic,
        matchedArticles: inspection.matchedArticles,
        allInventoryCount: inspection.allInventoryCount,
        allCategories: inspection.allCategories,
        intelligence: inspection.intelligence,
      });
    } catch (error) {
      console.error(`[AIController] getContentStudioIntelligence error: ${formatSafeError(error)}`);
      res.status(500).json({
        error: getSafeErrorMessage(error, "Failed to analyze content intelligence"),
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/brief
   * POST /api/ai/content-studio/brief
   * Generates a structured Content Brief for a selected Content Idea.
   */
  generateContentStudioBrief = asyncHandler(async (req, res) => {
    const { idea, existingCategories, authorInput } = req.body || {};

    if (!idea || typeof idea !== "object" || Array.isArray(idea)) {
      return res.status(400).json({ error: "idea is required with at least a title" });
    }
    const validationErr =
      validateRequiredString(idea.title, "idea.title", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateOptionalString(idea.angle, "idea.angle", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
      validateOptionalString(idea.description, "idea.description", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
      validateOptionalString(authorInput, "authorInput", AI_INPUT_LIMITS.MEDIUM_TEXT) ||
      validateArrayBounds(existingCategories, "existingCategories", { max: AI_INPUT_LIMITS.MAX_ARRAY_ITEMS });
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    const userId = req.userInfo?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    try {
      const brief = await briefGeneratorService.generate(
        {
          idea,
          existingCategories: Array.isArray(existingCategories) ? existingCategories : undefined,
          ...(authorInput ? { authorInput } : {}),
          language: validatedLocale,
        },
        {
          userId,
          ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
          ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
        }
      );

      res.json({
        status: "success",
        brief,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioBrief error: ${formatSafeError(error)}`);
      const rawResumeStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status = typeof rawResumeStatus === "number" && rawResumeStatus >= 400 && rawResumeStatus < 600 ? rawResumeStatus : 500;
      if (typeof error?.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      res.status(status).json({
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Failed to generate content brief"),
        ...(typeof error?.retryAfterSeconds === "number" ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/outline
   * POST /api/ai/content-studio/outline
   * Generates a structured Content Outline from an idea and content brief.
   */
  generateContentStudioOutline = asyncHandler(async (req, res) => {
    const { idea, contentBrief } = req.body || {};

    const ideaCheck = validateAndNormalizeContentIdea(idea);
    if (!ideaCheck.ok) {
      return res.status(400).json({ error: ideaCheck.error });
    }

    const briefCheck = validateAndNormalizeContentBrief(
      contentBrief,
      ideaCheck.idea.category
    );
    if (!briefCheck.ok) {
      return res.status(400).json({ error: briefCheck.error });
    }

    const userId = req.userInfo?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";
    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    try {
      const execCtx = createExecutionContext({
        verifiedUserId: userId,
        locale: validatedLocale,
        featureId: "content_studio_outline",
        ...(req.body.brandVoice !== undefined && { brandVoice: req.body.brandVoice }),
        ...(req.body.brandVoiceId !== undefined && { brandVoiceId: req.body.brandVoiceId }),
        signal: abortController.signal,
      });

      const outlineResult = await outlineAgent.execute(
        {
          idea: ideaCheck.idea,
          contentBrief: briefCheck.brief,
          language: validatedLocale,
        },
        execCtx
      );

      res.json({
        status: "success",
        outline: outlineResult.data,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioOutline error: ${formatSafeError(error)}`);
      const rawResumeStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status = typeof rawResumeStatus === "number" && rawResumeStatus >= 400 && rawResumeStatus < 600 ? rawResumeStatus : 500;
      if (typeof error?.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      res.status(status).json({
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Failed to generate content outline"),
        ...(typeof error?.retryAfterSeconds === "number" ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/generate
   * POST /api/ai/content-studio/generate
   * Executes the checkpoint-backed Sprint 4 Content Studio pipeline via
   * ContentGenerationOrchestrator + WorkflowJobProcessor with optional
   * `enableResearch`, `enableFactCheck`, and `enableAEO`.
   * Never auto-publishes (`published: false`, `requiresHumanApproval: true`).
   */
  generateContentStudioArticle = asyncHandler(async (req, res) => {
    const verifiedUserId = req.userInfo?._id?.toString();
    if (!verifiedUserId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const {
      idea,
      contentBrief,
      outline,
      additionalInstructions,
      enableResearch,
      researchQuery,
      enableFactCheck,
      enableAEO,
      enableEditorPass,
      articleId,
      forceNew,
      async: isAsyncMode,
    } = body;

    const ideaCheck = validateAndNormalizeContentIdea(idea);
    if (!ideaCheck.ok) {
      return res.status(400).json({ error: ideaCheck.error });
    }

    const briefCheck = validateAndNormalizeContentBrief(
      contentBrief,
      ideaCheck.idea.category
    );
    if (!briefCheck.ok) {
      return res.status(400).json({ error: briefCheck.error });
    }

    const boolFields = [
      ["enableResearch", enableResearch],
      ["enableFactCheck", enableFactCheck],
      ["enableAEO", enableAEO],
      ["enableEditorPass", enableEditorPass],
      ["forceNew", forceNew],
      ["async", isAsyncMode],
    ];
    for (const [fieldName, val] of boolFields) {
      if (val !== undefined && typeof val !== "boolean") {
        return res.status(400).json({ error: `${fieldName} must be a boolean` });
      }
    }

    const strCheck =
      validateOptionalString(researchQuery, "researchQuery", 400) ||
      validateOptionalString(additionalInstructions, "additionalInstructions", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (strCheck) {
      return res.status(400).json({ error: strCheck });
    }

    let validatedOutline = undefined;
    if (outline !== undefined && outline !== null) {
      const outlineParsed = ContentOutlineSchema.safeParse(outline);
      if (
        !outlineParsed.success ||
        !outlineParsed.data.title.trim() ||
        outlineParsed.data.sections.length < 1 ||
        outlineParsed.data.sections.length > 50
      ) {
        return res.status(400).json({
          error: "outline must be a valid ContentOutline with a non-empty title and 1..50 sections",
        });
      }
      validatedOutline = outlineParsed.data;
    }

    const explicitLang = body.language ?? body.locale;
    if (
      explicitLang !== undefined &&
      explicitLang !== null &&
      (typeof explicitLang !== "string" || !["en", "vi"].includes(explicitLang.toLowerCase().trim()))
    ) {
      return res.status(400).json({ error: 'language/locale must be "en" or "vi"' });
    }
    const targetLocale = String(explicitLang || req.headers["x-locale"] || "en").toLowerCase().trim();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    let verifiedArticleId = undefined;
    if (articleId !== undefined && articleId !== null && articleId !== "") {
      if (!isValidObjectId(articleId)) {
        return res.status(400).json({ error: "Invalid articleId format" });
      }
      const existingPost = await Post.findById(articleId).select("_id author");
      if (!existingPost) {
        return res.status(404).json({ error: "Article not found" });
      }
      const isOwner = existingPost.author && existingPost.author.toString() === verifiedUserId;
      if (!isOwner && !isAdminUser(req.userInfo)) {
        return res.status(403).json({ error: "Forbidden: You do not own this article" });
      }
      verifiedArticleId = String(existingPost._id);
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const resolvedBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
        userId: verifiedUserId,
        brandVoice: body.brandVoice,
        brandVoiceId: body.brandVoiceId,
      });
      const cleanBrandVoiceId =
        typeof body.brandVoiceId === "string" && body.brandVoiceId.trim() && isValidObjectId(body.brandVoiceId.trim())
          ? body.brandVoiceId.trim()
          : undefined;

      const studioModelCheck = validateSelectableModelId(body.model);
      if (!studioModelCheck.valid) {
        return res.status(400).json({ error: studioModelCheck.error });
      }

      const rawInput = {
        idea: ideaCheck.idea,
        contentBrief: briefCheck.brief,
        ...(validatedOutline !== undefined && { outline: validatedOutline }),
        ...(typeof additionalInstructions === "string" && additionalInstructions.trim()
          ? { additionalInstructions: additionalInstructions.trim() }
          : {}),
        ...(enableResearch !== undefined && { enableResearch }),
        ...(typeof researchQuery === "string" && researchQuery.trim()
          ? { researchQuery: researchQuery.trim() }
          : {}),
        ...(enableFactCheck !== undefined && { enableFactCheck }),
        ...(enableAEO !== undefined && { enableAEO }),
        ...(enableEditorPass !== undefined && { enableEditorPass }),
        locale: validatedLocale,
        ...(verifiedArticleId !== undefined && { articleId: verifiedArticleId }),
        ...(cleanBrandVoiceId !== undefined && { brandVoiceId: cleanBrandVoiceId }),
        ...(studioModelCheck.modelId !== undefined && { model: studioModelCheck.modelId }),
      };

      if (isAsyncMode === true) {
        const queued = await workflowJobProcessor.enqueueWorkflowJob({
          verifiedUserId,
          rawInput,
          ...(resolvedBrandVoice !== undefined && { resolvedBrandVoice }),
          ...(forceNew !== undefined && { forceNew }),
        });

        if (res.writableEnded) return;
        if (queued.dispatchStatus === "completed" && queued.result) {
          return res.json({
            status: "success",
            jobId: String(queued.job._id),
            job: toSafeJobStatusView(queued.job),
            isReplayed: queued.isReplayed,
            data: {
              ...queued.result,
              published: false,
              requiresHumanApproval: true,
            },
          });
        }

        return res.status(202).json({
          status: "accepted",
          jobId: String(queued.job._id),
          job: toSafeJobStatusView(queued.job),
          isReplayed: false,
        });
      }

      const { job, result, isReplayed } = await workflowJobProcessor.executeWorkflowJob({
        verifiedUserId,
        rawInput,
        ...(resolvedBrandVoice !== undefined && { resolvedBrandVoice }),
        ...(forceNew !== undefined && { forceNew }),
        signal: abortController.signal,
      });

      if (res.writableEnded) return;
      return res.json({
        status: "success",
        jobId: String(job._id),
        job: toSafeJobStatusView(job),
        isReplayed,
        data: {
          ...result,
          published: false,
          requiresHumanApproval: true,
        },
      });
    } catch (error) {
      if (abortController.signal.aborted && res.writableEnded) {
        return;
      }
      console.error(`[AIController] generateContentStudioArticle error: ${formatSafeError(error)}`);
      const rawErrStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status =
        typeof rawErrStatus === "number" && rawErrStatus >= 400 && rawErrStatus < 600
          ? rawErrStatus
          : 500;
      if (typeof error?.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      return res.status(status).json({
        status: "error",
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Failed to generate content studio article"),
        ...(typeof error?.retryAfterSeconds === "number"
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    }
  });

  /**
   * GET /ai/v1/jobs/:jobId
   * Returns a safe, redacted status view for an AIJob (owner or verified admin only).
   * Never exposes internal checkpoint payloads, prompts, tokens, or secrets.
   */
  getWorkflowJobStatus = asyncHandler(async (req, res) => {
    const { jobId } = req.params;
    if (!isValidObjectId(jobId)) {
      return res.status(400).json({ error: "Invalid jobId format" });
    }
    const job = await AIJob.findById(jobId);
    if (!job) {
      return res.status(404).json({ error: "Workflow job not found" });
    }
    const verifiedUserId = req.userInfo._id.toString();
    const isOwner = job.user && job.user.toString() === verifiedUserId;
    if (!isOwner && !isAdminUser(req.userInfo)) {
      return res.status(403).json({ error: "Access denied. You do not own this workflow job." });
    }
    const completedResult =
      job.status === "completed"
        ? workflowJobProcessor.getCompletedJobResult(job)
        : null;

    return res.json({
      status: "success",
      job: toSafeJobStatusView(job),
      ...(completedResult
        ? {
            data: {
              ...completedResult,
              published: false,
              requiresHumanApproval: true,
            },
          }
        : {}),
    });
  });

  /**
   * POST /ai/v1/jobs/:jobId/resume
   * Verifies dispatchability BEFORE claiming the AIJob lease, then atomically
   * claims and dispatches remaining workflow stages via WorkflowJobProcessor
   * (owner or verified admin only; never trusts client-supplied userId).
   */
  resumeWorkflowJob = asyncHandler(async (req, res) => {
    const { jobId } = req.params;
    if (!isValidObjectId(jobId)) {
      return res.status(400).json({ error: "Invalid jobId format" });
    }
    const verifiedUserId = req.userInfo._id.toString();
    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });
    try {
      const { job, result } = await workflowJobProcessor.resumeAndDispatchJob({
        jobId,
        actorUserId: verifiedUserId,
        isAdmin: isAdminUser(req.userInfo),
        workerId: `api_resume_${verifiedUserId.slice(-6)}_${Date.now().toString(36)}`,
        signal: abortController.signal,
      });
      if (res.writableEnded) return;
      return res.json({
        status: "success",
        job: toSafeJobStatusView(job),
        data: {
          ...result,
          published: false,
          requiresHumanApproval: true,
        },
      });
    } catch (error) {
      if (abortController.signal.aborted && res.writableEnded) {
        return;
      }
      const rawResumeStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status = typeof rawResumeStatus === "number" && rawResumeStatus >= 400 && rawResumeStatus < 600 ? rawResumeStatus : 500;
      if (typeof error?.retryAfterSeconds === "number" && error.retryAfterSeconds > 0) {
        res.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      return res.status(status).json({
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Unable to resume workflow job"),
      });
    }
  });

  /**
   * POST /ai/v1/jobs/:jobId/cancel
   * Explicitly cancels a non-terminal workflow job and aborts active in-process signal (owner or verified admin only).
   */
  cancelWorkflowJob = asyncHandler(async (req, res) => {
    const { jobId } = req.params;
    if (!isValidObjectId(jobId)) {
      return res.status(400).json({ error: "Invalid jobId format" });
    }
    const job = await AIJob.findById(jobId);
    if (!job) {
      return res.status(404).json({ error: "Workflow job not found" });
    }
    const verifiedUserId = req.userInfo._id.toString();
    const isOwner = job.user && job.user.toString() === verifiedUserId;
    if (!isOwner && !isAdminUser(req.userInfo)) {
      return res.status(403).json({ error: "Access denied. You do not own this workflow job." });
    }
    try {
      const cancelled = await workflowJobProcessor.cancelJob(jobId, "Cancelled by user");
      return res.json({
        status: "success",
        job: toSafeJobStatusView(cancelled),
      });
    } catch (error) {
      const rawResumeStatus = typeof error?.status === "number" ? error.status : error?.statusCode;
      const status = typeof rawResumeStatus === "number" && rawResumeStatus >= 400 && rawResumeStatus < 600 ? rawResumeStatus : 500;
      return res.status(status).json({
        ...(error?.code ? { code: error.code } : {}),
        error: getSafeErrorMessage(error, "Unable to cancel workflow job"),
      });
    }
  });

  /**
   * GET /ai/v1/models
   * Returns selectable content generation models with live server provider availability.
   */
  getSelectableModels = asyncHandler(async (_req, res) => {
    const status = getSelectableModelsStatus();
    res.json({
      status: "success",
      data: status,
    });
  });

  /**
   * GET /ai/v1/admin/settings/credentials
   * Lists all AI & Media provider API key statuses (masked only — never returns plaintext keys).
   */
  getAdminCredentials = asyncHandler(async (_req, res) => {
    const credentials = await aiCredentialsService.listStatus();
    res.json({
      status: "success",
      data: { credentials },
    });
  });

  /**
   * PUT /ai/v1/admin/settings/credentials/:provider
   * Encrypts (AES-256-GCM), persists to MongoDB, and hot-reloads the provider in memory.
   */
  saveAdminCredential = asyncHandler(async (req, res) => {
    const { provider } = req.params;
    const { apiKey } = req.body || {};

    if (!isValidCredentialProvider(provider)) {
      return res.status(400).json({ error: `Unsupported provider "${provider}".` });
    }
    if (typeof apiKey !== "string" || apiKey.trim().length < 8) {
      return res.status(400).json({ error: "A valid apiKey (min 8 characters) is required." });
    }

    const saved = await aiCredentialsService.saveKey(
      provider,
      apiKey,
      req.userInfo?._id?.toString()
    );
    res.json({
      status: "success",
      data: saved,
    });
  });

  /**
   * DELETE /ai/v1/admin/settings/credentials/:provider
   * Removes an encrypted API key from MongoDB and unloads the live provider.
   */
  removeAdminCredential = asyncHandler(async (req, res) => {
    const { provider } = req.params;
    if (!isValidCredentialProvider(provider)) {
      return res.status(400).json({ error: `Unsupported provider "${provider}".` });
    }

    await aiCredentialsService.removeKey(provider);
    res.json({
      status: "success",
      data: { provider, removed: true },
    });
  });

  /**
   * POST /ai/v1/admin/settings/credentials/:provider/test
   * Tests a supplied or currently saved API key live against the provider API.
   */
  testAdminCredential = asyncHandler(async (req, res) => {
    const { provider } = req.params;
    const { apiKey } = req.body || {};
    if (!isValidCredentialProvider(provider)) {
      return res.status(400).json({ error: `Unsupported provider "${provider}".` });
    }

    const result = await aiCredentialsService.testKey(
      provider,
      typeof apiKey === "string" ? apiKey : undefined
    );
    res.json({
      status: "success",
      data: result,
    });
  });

  initController = () => {
    this._router.get(    `${this._rootPath}/models`,                                 AuthMiddleware, this.getSelectableModels);
    this._router.get(    `${this._rootPath}/admin/settings/credentials`,             AdminMiddleware, this.getAdminCredentials);
    this._router.put(    `${this._rootPath}/admin/settings/credentials/:provider`,   AdminMiddleware, this.saveAdminCredential);
    this._router.delete( `${this._rootPath}/admin/settings/credentials/:provider`,   AdminMiddleware, this.removeAdminCredential);
    this._router.post(   `${this._rootPath}/admin/settings/credentials/:provider/test`, AdminMiddleware, this.testAdminCredential);
    this._router.get( `${this._rootPath}/jobs/:jobId`,          AuthMiddleware, this.getWorkflowJobStatus);
    this._router.post(`${this._rootPath}/jobs/:jobId/resume`,   AuthMiddleware, aiTextLimiter, this.resumeWorkflowJob);
    this._router.post(`${this._rootPath}/jobs/:jobId/cancel`,   AuthMiddleware, this.cancelWorkflowJob);
    this._router.get( `${this._rootPath}/features`,           AuthMiddleware, this.getFeatures);
    this._router.get( `${this._rootPath}/features/:id`,       AuthMiddleware, this.getFeatureById);
    this._router.post(`${this._rootPath}/planner`,            AuthMiddleware, aiTextLimiter, this.planArticle);
    this._router.post(`${this._rootPath}/writer`,             AuthMiddleware, aiTextLimiter, this.writeArticle);
    this._router.post(`${this._rootPath}/writer/stream`,      AuthMiddleware, aiTextLimiter, this.streamArticle);
    this._router.post(`${this._rootPath}/translate`,          AuthMiddleware, aiTextLimiter, this.translateArticle);
    this._router.post(`${this._rootPath}/structure`,          AuthMiddleware, this.structureArticle);
    this._router.post(`${this._rootPath}/enhance`,            AuthMiddleware, aiTextLimiter, this.enhanceContent);
    this._router.post(`${this._rootPath}/enhance-images`,     AuthMiddleware, aiTextLimiter, this.enhanceImages);
    this._router.post(`${this._rootPath}/publisher/generate`, AuthMiddleware, aiTextLimiter, this.publisherGenerate);
    this._router.post(`${this._rootPath}/publisher`,          AuthMiddleware, aiTextLimiter, this.publishMultiAgent);
    this._router.post(`${this._rootPath}/publisher/cover-image`, AuthMiddleware, aiImageGenLimiter, this.regeneratePublisherCoverImage);
    this._router.post(`${this._rootPath}/publisher/one-click`,   AuthMiddleware, aiTextLimiter, this.oneClickPublish);
    this._router.post(`${this._rootPath}/internal-link`,        AuthMiddleware, aiTextLimiter, this.processInternalLinks);
    this._router.get( `${this._rootPath}/brand-voice`,          AuthMiddleware, this.getBrandVoices);
    this._router.post(`${this._rootPath}/brand-voice`,         AuthMiddleware, this.createBrandVoice);
    this._router.delete(`${this._rootPath}/brand-voice/:id`,   AuthMiddleware, this.deleteBrandVoice);
    this._router.get( `${this._rootPath}/image/providers`,    AuthMiddleware, this.getImageProviders);
    this._router.post(`${this._rootPath}/image/generate`,     AuthMiddleware, aiImageGenLimiter, this.generateImage);
    this._router.post(`${this._rootPath}/images/generate`,    AuthMiddleware, aiImageGenLimiter, this.generateTechnicalIllustration);
    this._router.post(`/ai/images/generate`,                  AuthMiddleware, aiImageGenLimiter, this.generateTechnicalIllustration);
    this._router.post(`${this._rootPath}/images/describe`,    AuthMiddleware, aiTextLimiter, this.suggestImageText);
    this._router.post(`${this._rootPath}/image/edit`,         AuthMiddleware, aiImageGenLimiter, this.editImage);
    this._router.post(`${this._rootPath}/images/search`,      AuthMiddleware, mediaSearchLimiter, this.searchImages);
    this._router.post(`/ai/images/search`,                    AuthMiddleware, mediaSearchLimiter, this.searchImages);
    this._router.post(`${this._rootPath}/images/batch-search`, AuthMiddleware, mediaSearchLimiter, this.batchSearchImages);
    this._router.post(`/ai/images/batch-search`,               AuthMiddleware, mediaSearchLimiter, this.batchSearchImages);
    this._router.post(`${this._rootPath}/images/import`,      AuthMiddleware, this.importStockImage);
    this._router.post(`/ai/images/import`,                    AuthMiddleware, this.importStockImage);
    this._router.post(`${this._rootPath}/diagram/generate`,   AuthMiddleware, aiTextLimiter, this.generateDiagram);
    this._router.post(`${this._rootPath}/visuals/chart`,      AuthMiddleware, aiTextLimiter, this.generateVisualChart);
    this._router.post(`/ai/visuals/chart`,                    AuthMiddleware, aiTextLimiter, this.generateVisualChart);
    this._router.get( `${this._rootPath}/telemetry`,          AdminMiddleware, this.getTelemetry);

    // AI Content Studio (shared ai_content_studio workload bucket across all aliases)
    this._router.post(`${this._rootPath}/content-studio/ideas`, AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioIdeas);
    this._router.post(`/api/ai/content-studio/ideas`,          AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioIdeas);
    this._router.post(`${this._rootPath}/content-studio/brief`, AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioBrief);
    this._router.post(`/api/ai/content-studio/brief`,          AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioBrief);
    this._router.post(`${this._rootPath}/content-studio/outline`, AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioOutline);
    this._router.post(`/api/ai/content-studio/outline`,          AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioOutline);
    this._router.post(`${this._rootPath}/content-studio/generate`, AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioArticle);
    this._router.post(`/api/ai/content-studio/generate`,          AuthMiddleware, aiContentStudioLimiter, this.generateContentStudioArticle);
    this._router.post(`${this._rootPath}/content-studio/intelligence`, AuthMiddleware, aiContentStudioLimiter, this.getContentStudioIntelligence);
    this._router.post(`/api/ai/content-studio/intelligence`,          AuthMiddleware, aiContentStudioLimiter, this.getContentStudioIntelligence);

    // Sprint 3: Visual Intelligence, Decision Engine & Batch Pipeline
    this._router.post(`${this._rootPath}/visuals/classify`,       AuthMiddleware, this.classifyVisuals);
    this._router.post(`/ai/visuals/classify`,                     AuthMiddleware, this.classifyVisuals);
    this._router.post(`${this._rootPath}/visuals/batch-generate`, AuthMiddleware, aiImageGenLimiter, this.batchGenerateVisuals);
    this._router.post(`/ai/visuals/batch-generate`,               AuthMiddleware, aiImageGenLimiter, this.batchGenerateVisuals);
    this._router.post(`${this._rootPath}/visuals/analytics`,      AuthMiddleware, this.recordVisualAnalytics);
    this._router.post(`/ai/visuals/analytics`,                    AuthMiddleware, this.recordVisualAnalytics);
    this._router.get( `${this._rootPath}/visuals/analytics/stats`, AuthMiddleware, this.getVisualAnalyticsStats);
    this._router.get( `/ai/visuals/analytics/stats`,              AuthMiddleware, this.getVisualAnalyticsStats);
  };

  /**
   * POST /ai/images/generate
   * POST /ai/v1/images/generate
   * Generates a technical illustration, saves to Cloudinary & Asset library.
   * Conforms to Sprint 3 specifications:
   * Validates:
   *   - prompt length (3 - 1000 characters)
   *   - supported style preset
   *   - supported aspect ratio
   *   - authenticated user (401 if missing)
   *   - per-user rate limits (429 if exceeded)
   */
  generateTechnicalIllustration = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id?.toString() || req.user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const { prompt, style, aspectRatio, seed, force, suggestionId } = req.body;

    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ error: "prompt is required" });
    }

    const cleanPrompt = prompt.trim();
    if (cleanPrompt.length < 3 || cleanPrompt.length > 1000) {
      return res.status(400).json({
        error: "prompt length must be between 3 and 1000 characters",
      });
    }

    const targetStyle = style || "isometric";
    if (!imageGenerationService.isValidStyle(targetStyle)) {
      return res.status(400).json({
        error: `Invalid style. Supported styles: ${ImageGenerationService.SUPPORTED_STYLES.join(", ")}`,
      });
    }

    const targetRatio = aspectRatio || "16:9";
    if (!imageGenerationService.isValidAspectRatio(targetRatio)) {
      return res.status(400).json({
        error: `Invalid aspectRatio. Supported ratios: ${ImageGenerationService.SUPPORTED_ASPECT_RATIOS.join(", ")}`,
      });
    }

    try {
      const asset = await imageGenerationService.generateTechnicalIllustration({
        prompt: cleanPrompt,
        style: targetStyle,
        aspectRatio: targetRatio,
        seed: seed !== undefined ? Number(seed) : undefined,
        userId,
        suggestionId: suggestionId ? String(suggestionId).trim() : undefined,
        force: Boolean(force),
        skipServiceRateLimit: true,
      });

      res.json({
        status: "success",
        data: asset,
      });
    } catch (err) {
      if (err.status === 429 || err.code === "RATE_LIMIT_EXCEEDED") {
        return res.status(429).json({ error: err.message });
      }
      if (err.name === "ImageGenerationUnavailableError") {
        return res.status(err.status).json({ error: err.message, message: err.message, code: err.code });
      }
      throw err;
    }
  });

  /**
   * POST /ai/v1/images/describe
   * Suggests alt text and a caption for one article image. Saves nothing.
   */
  suggestImageText = asyncHandler(async (req, res) => {
    const { imageUrl, locale, context } = req.body || {};
    if (typeof imageUrl !== "string" || !imageUrl.trim() || imageUrl.length > 2048) {
      return res.status(400).json({ error: "imageUrl is required" });
    }
    if (locale !== "en" && locale !== "vi") {
      return res.status(400).json({ error: "locale must be en or vi" });
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const suggestion = await imageTextService.suggest(
        {
          imageUrl: imageUrl.trim(),
          locale,
          context: typeof context === "string" ? context : undefined,
          userId: req.userInfo._id.toString(),
        },
        abortController.signal
      );
      return res.json({ status: "success", data: suggestion });
    } catch (err) {
      if (abortController.signal.aborted) return;
      if (err.name === "ImageNotReadableError") {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      console.warn(`[AIController] Image text suggestion failed: ${err.message}`);
      return res.status(503).json({
        error: "AI cannot suggest text for this image right now. Try again later.",
        code: "AI_UNAVAILABLE",
      });
    }
  });

  /**
   * POST /ai/visuals/classify
   * POST /ai/v1/visuals/classify
   * Analyzes section heading/content or full markdown article and returns visual recommendations.
   */
  classifyVisuals = asyncHandler(async (req, res) => {
    const { heading, content, markdown, level } = req.body || {};

    if (markdown !== undefined && markdown !== null && markdown !== "") {
      const markdownErr = validateRequiredString(markdown, "markdown", AI_INPUT_LIMITS.DOCUMENT_TEXT);
      if (markdownErr) {
        return res.status(400).json({ error: markdownErr });
      }
      const sections = visualClassifierService.analyzeArticle(markdown);
      return res.json({
        status: "success",
        total: sections.length,
        data: sections,
      });
    }

    const sectionErr =
      validateRequiredString(heading, "heading", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateOptionalString(content, "content", AI_INPUT_LIMITS.LONG_TEXT);
    if (sectionErr) {
      return res.status(400).json({ error: sectionErr });
    }

    const recommendation = visualClassifierService.classifySection(
      String(heading).trim(),
      content ? String(content).trim() : "",
      typeof level === "number" ? level : undefined
    );

    res.json({
      status: "success",
      data: recommendation,
    });
  });

  /**
   * POST /ai/v1/visuals/chart
   * POST /ai/visuals/chart
   * Generates a real editorial data chart (QuickChart.io PNG URL) from a section's content.
   */
  generateVisualChart = asyncHandler(async (req, res) => {
    const { heading, sectionContent, chartType } = req.body || {};

    const headingErr = validateRequiredString(heading, "heading", AI_INPUT_LIMITS.SHORT_TEXT);
    if (headingErr) {
      return res.status(400).json({ error: headingErr });
    }
    const contentErr = validateOptionalString(sectionContent, "sectionContent", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (contentErr) {
      return res.status(400).json({ error: contentErr });
    }

    const result = await chartGeneratorService.generateChart({
      heading: String(heading).trim(),
      sectionContent: sectionContent ? String(sectionContent) : "",
      chartType: chartType ? String(chartType) : "auto",
    });

    res.json({
      status: "success",
      data: result,
    });
  });

  /**
   * POST /ai/visuals/batch-generate
   * POST /ai/v1/visuals/batch-generate
   * Executes batch visual pipeline: skips completed, generates/searches remaining, inserts automatically.
   */
  batchGenerateVisuals = asyncHandler(async (req, res) => {
    const { markdown, preferredStyle, postId } = req.body || {};

    const markdownErr = validateRequiredString(markdown, "markdown", AI_INPUT_LIMITS.DOCUMENT_TEXT);
    if (markdownErr) {
      return res.status(400).json({ error: markdownErr });
    }

    const userId = req.userInfo?._id;
    if (postId) {
      const ownership = await verifyPostOwnership(postId, userId);
      if (!ownership.ok) {
        return res.status(ownership.status).json({ error: ownership.error });
      }
    }

    const result = await batchVisualService.executeBatchPipeline({
      markdown: String(markdown),
      userId: userId ? userId.toString() : null,
      postId: postId ? postId.toString() : null,
      preferredStyle,
    });

    res.json({
      status: "success",
      data: result,
    });
  });

  /**
   * POST /ai/visuals/analytics
   * POST /ai/v1/visuals/analytics
   * Records author action telemetry: generated, accepted, regenerated, deleted, search_preferred.
   */
  recordVisualAnalytics = asyncHandler(async (req, res) => {
    const {
      heading,
      visualType,
      recommendedAction,
      actionTaken,
      preset,
      prompt,
      confidence,
      metadata,
      postId,
    } = req.body || {};

    const analyticsErr =
      validateRequiredString(actionTaken, "actionTaken", 100) ||
      validateOptionalString(heading, "heading", AI_INPUT_LIMITS.SHORT_TEXT) ||
      validateOptionalString(prompt, "prompt", AI_INPUT_LIMITS.MEDIUM_TEXT);
    if (analyticsErr) {
      return res.status(400).json({ error: analyticsErr });
    }

    const userId = req.userInfo?._id;
    if (postId) {
      const ownership = await verifyPostOwnership(postId, userId);
      if (!ownership.ok) {
        return res.status(ownership.status).json({ error: ownership.error });
      }
    }

    try {
      const record = await visualAnalyticsService.recordEvent({
        userId: userId ? userId.toString() : null,
        postId,
        heading,
        visualType,
        recommendation: req.body.recommendation,
        recommendedAction,
        actionTaken,
        preset,
        prompt,
        confidence: confidence ? Number(confidence) : undefined,
        metadata,
      });

      res.json({
        status: "success",
        data: record,
      });
    } catch (err) {
      return res.status(400).json({
        status: "error",
        error: getSafeErrorMessage(err, "Failed to record visual analytics"),
      });
    }
  });

  /**
   * GET /ai/visuals/analytics/stats
   * GET /ai/v1/visuals/analytics/stats
   * Aggregates telemetry stats.
   */
  getVisualAnalyticsStats = asyncHandler(async (req, res) => {
    const userId = req.userInfo?._id || req.user?._id;
    const stats = await visualAnalyticsService.getStats(userId ? userId.toString() : null);

    res.json({
      status: "success",
      data: stats,
    });
  });

}

module.exports = AIController;

