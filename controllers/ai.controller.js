const express = require("express");
const { Controller } = require("../core");
const asyncHandler = require("../utils/asyncHandler");
const { formatSafeError } = require("../utils/sanitizeError");
const { AuthMiddleware, AdminMiddleware, OptionalAuthMiddleware } = require("../middlewares/auth.middleware");
const { mediaSearchLimiter } = require("../middlewares/mediaRateLimit.middleware");
const { buildSearchQuery } = require("../services/imageSearch/searchQueryBuilder");
const { CreateArticlePlanningWorkflow, CreateArticleWorkflow, ArticleTranslationWorkflow, WriterAgent, diagramAgent, PublisherOrchestrator, PublisherCoverImageService, BrandVoiceService, InternalLinkAgent, aiFeatureRegistry, ideaGeneratorService, briefGeneratorService, outlineGeneratorService, contentInventoryService } = require("../ai");
const { ContentStructureService } = require("../ai/content/contentStructure.service");
const { PublisherPipelineWorkflow } = require("../ai/workflow/publisherPipeline.workflow");
const { aiImageGenerationOrchestratorService } = require("../services/aiImageGeneration.services");
const { aiImageEditingOrchestratorService } = require("../services/aiImageEditing.services");
const { imageSearchService } = require("../services/imageSearch.service");
const { imageGenerationService, ImageGenerationService } = require("../services/imageGeneration.service");
const { imageImportService } = require("../services/imageImport.service");
const { visualClassifierService } = require("../ai/visual-intelligence/visualClassifier.service");
const { batchVisualService } = require("../services/batchVisual.service");
const { visualAnalyticsService } = require("../services/visualAnalytics.service");
const { Post, ArticleVersion } = require("../models");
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
    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }
    if (!audience || !audience.trim()) {
      return res.status(400).json({ error: "audience is required" });
    }
    if (!goal || !goal.trim()) {
      return res.status(400).json({ error: "goal is required" });
    }
    if (!tone || !tone.trim()) {
      return res.status(400).json({ error: "tone is required" });
    }
    if (!length || !length.trim()) {
      return res.status(400).json({ error: "length is required" });
    }
    if (!category || !category.trim()) {
      return res.status(400).json({ error: "category is required" });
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
      context: {
        language: validatedLocale,
        userPreference: req.body.userPreference || "",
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
    const { plan, additionalInstructions } = req.body;

    // 1. Validate request parameters
    if (!plan) {
      return res.status(400).json({ error: "plan is required" });
    }
    if (!plan.title || !plan.title.trim()) {
      return res.status(400).json({ error: "plan.title is required" });
    }
    if (!Array.isArray(plan.outline) || plan.outline.length === 0) {
      return res.status(400).json({ error: "plan.outline is required and must be a non-empty array" });
    }

    // 2. Resolve feature and execute writing workflow
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    const feature = aiFeatureRegistry.get("article_writer");
    const workflow = new CreateArticleWorkflow();
    const result = await workflow.execute({
      plan,
      additionalInstructions: additionalInstructions || "",
      language: validatedLocale,
    }, {
      context: {
        language: validatedLocale,
        userPreference: req.body.userPreference || "",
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
    const { plan, additionalInstructions } = req.body;

    // 1. Validate request parameters
    if (!plan) {
      return res.status(400).json({ error: "plan is required" });
    }
    if (!plan.title || !plan.title.trim()) {
      return res.status(400).json({ error: "plan.title is required" });
    }
    if (!Array.isArray(plan.outline) || plan.outline.length === 0) {
      return res.status(400).json({ error: "plan.outline is required and must be a non-empty array" });
    }

    // 2. Set event stream headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders(); // Ensure headers are sent immediately

    const abortController = new AbortController();

    // Bind connection close to abort signal for cooperative cancellation
    req.on("close", () => {
      console.log("[AIController] Client closed connection, aborting writing stream...");
      abortController.abort();
    });

    // 3. Instantiate WriterAgent
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";
    const langLabel = validatedLocale === "vi" ? "Vietnamese (Tiếng Việt)" : "English";
    const agent = new WriterAgent();

    try {
      const stream = agent.executeStream({
        plan,
        additionalInstructions: `${additionalInstructions || ""}\n\nCRITICAL LANGUAGE REQUIREMENT: Write the ENTIRE article strictly in ${langLabel}. All section headings, paragraphs, bullet points, callouts, and explanations must strictly match ${langLabel}. Do NOT mix English and Vietnamese.`,
        language: validatedLocale,
      }, {
        promptVersionOverride: "v2", // Force text-only markdown prompt (writer.v2.md)
        maxTokensOverride: 8192, // High token output cap for full 15-section articles
        signal: abortController.signal,
        context: {
          language: validatedLocale,
          userPreference: req.body.userPreference || "",
        }
      });

      for await (const chunk of stream) {
        res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
      }

      res.write("data: [DONE]\n\n");
      res.end();
    } catch (err) {
      if (err.name === "AbortError" || abortController.signal.aborted) {
        console.log("[AIController] Article writing successfully aborted by request signal.");
        if (!res.writableEnded) res.end();
        return;
      }
      console.error(`[AIController] Streaming failure encountered: ${formatSafeError(err)}`);
      if (!res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ error: err.message || "Streaming failed" })}\n\n`);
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
        context: {
          language: tgt,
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
    const {
      prompt,
      negativePrompt,
      aspectRatio,
      style,
      count,
      providerId,
      folderId,
    } = req.body;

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
      req.user._id,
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
    const { sourceMediaId, operation, ...rest } = req.body;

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
      req.user._id,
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
      additionalInstructions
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
            error: entry.error ? entry.error.message : null,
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
      }
    });
  });

  /**
   * POST /ai/v1/enhance
   * Triggers the AI content enhancement pipeline.
   */
  enhanceContent = asyncHandler(async (req, res) => {
    const { _id: userId } = req.userInfo;
    const { markdown, options } = req.body;

    if (!markdown || !markdown.trim()) {
      return res.status(400).json({ error: "markdown content is required" });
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
    } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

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
    const { topic, audience, additionalInstructions, coverSource } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const orchestrator = new PublisherOrchestrator();
    const resultContext = await orchestrator.execute(
      {
        topic: topic.trim(),
        audience: audience || "developers",
        additionalInstructions: additionalInstructions || "",
        coverSource: coverSource || "internet",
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
    const coverImage = await service.generateAndSaveCoverImage(
      {
        title: title.trim(),
        keywords: keywords || [],
        customPrompt: customPrompt || "",
        userId: userId ? userId.toString() : undefined,
        source: source || (customPrompt ? "ai" : "ai"),
      },
      abortController.signal
    );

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
    const { topic, audience, tone, length, additionalInstructions } = req.body;

    if (!topic || !topic.trim()) {
      return res.status(400).json({ error: "topic is required" });
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const orchestrator = new PublisherOrchestrator();
    const resultContext = await orchestrator.execute(
      {
        topic: topic.trim(),
        audience: audience || "developers",
        additionalInstructions: additionalInstructions || "",
        userId: userId ? userId.toString() : undefined,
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

    // Clean up headings in markdown before parsing to HTML
    let cleanedMarkdown = rawMarkdown
      .replace(/\r\n/g, "\n")
      .replace(/([^\n#])\n?(#{1,6}\s+[^\n]+)/g, "$1\n\n$2")
      .replace(/^(#{1,6}\s+[^\n]+)\n([^\n#])/gm, "$1\n\n$2")
      .replace(/^(#{1,6})\s+(?:#{1,6}\s+)+/gm, "$1 ")
      .trim();

    const initialHtml = cleanedMarkdown ? marked.parse(cleanedMarkdown) : "";
    const cleanText = cleanedMarkdown
      .replace(/#{1,6}\s+/g, "")
      .replace(/[*_`~]/g, "")
      .replace(/\n+/g, " ")
      .trim();

    // Create immutable initial ArticleVersion with source = ai
    const initialVersion = await ArticleVersion.create({
      articleId: postId,
      version: "1.0",
      markdown: rawMarkdown,
      html: initialHtml,
      blocks,
      changelog: req.body.changelog || "Initial AI generation via Autonomous Publisher Pipeline",
      createdBy: userId,
      source: "ai",
      createdAt: new Date(),
    });

    const draftPost = await Post.create({
      _id: postId,
      title: postTitle,
      slug: postSlug,
      description: resultContext.seo?.metaDescription || "",
      content: initialHtml,
      markdown: rawMarkdown,
      text: cleanText,
      blocks,
      contentVersion: "blocks-v1",
      published: false, // Save as Draft
      author: userId,
      image: resultContext.coverImage?._id ? resultContext.coverImage._id : undefined,
      currentVersionId: initialVersion._id,
      latestVersion: "1.0",
    });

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

    const service = new BrandVoiceService();
    const deleted = await service.deleteProfile(userId, id);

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
    const { blocks, currentPostId } = req.body;

    if (!Array.isArray(blocks) || blocks.length === 0) {
      return res.status(400).json({ error: "blocks array is required" });
    }

    const feature = aiFeatureRegistry.get("internal_links");
    const agent = new InternalLinkAgent();
    const result = await agent.execute({
      blocks,
      currentPostId,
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
    const { topic, contentGoal, numberOfIdeas, existingCategories } = req.body;

    if (!topic || typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ error: "topic is required and must not be empty" });
    }

    const userId = req.userInfo?._id?.toString() || req.user?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    try {
      const result = await ideaGeneratorService.generate(
        {
          topic: topic.trim(),
          contentGoal: contentGoal || "seo",
          numberOfIdeas: Number(numberOfIdeas) || 10,
          existingCategories: Array.isArray(existingCategories) ? existingCategories : undefined,
          language: validatedLocale,
        },
        { userId }
      );

      res.json({
        status: "success",
        ideas: result.ideas,
        intelligence: result.intelligence,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioIdeas error: ${formatSafeError(error)}`);
      res.status(500).json({
        error: error.message || "Failed to generate content ideas",
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/intelligence
   * POST /api/ai/content-studio/intelligence
   * Inspects OpenIdear's existing content inventory and returns Content Intelligence.
   */
  getContentStudioIntelligence = asyncHandler(async (req, res) => {
    const { topic } = req.body;

    if (!topic || typeof topic !== "string" || !topic.trim()) {
      return res.status(400).json({ error: "topic is required and must not be empty" });
    }

    try {
      const inspection = await contentInventoryService.inspectInventory(topic.trim());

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
        error: error.message || "Failed to analyze content intelligence",
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/brief
   * POST /api/ai/content-studio/brief
   * Generates a structured Content Brief for a selected Content Idea.
   */
  generateContentStudioBrief = asyncHandler(async (req, res) => {
    const { idea, existingCategories } = req.body;

    if (!idea || !idea.title) {
      return res.status(400).json({ error: "idea is required with at least a title" });
    }

    const userId = req.userInfo?._id?.toString() || req.user?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    try {
      const brief = await briefGeneratorService.generate(
        {
          idea,
          existingCategories: Array.isArray(existingCategories) ? existingCategories : undefined,
          language: validatedLocale,
        },
        { userId }
      );

      res.json({
        status: "success",
        brief,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioBrief error: ${formatSafeError(error)}`);
      res.status(500).json({
        error: error.message || "Failed to generate content brief",
      });
    }
  });

  /**
   * POST /ai/v1/content-studio/outline
   * POST /api/ai/content-studio/outline
   * Generates a structured Content Outline from an idea and content brief.
   */
  generateContentStudioOutline = asyncHandler(async (req, res) => {
    const { idea, contentBrief } = req.body;

    if (!idea || !idea.title) {
      return res.status(400).json({ error: "idea is required with at least a title" });
    }
    if (!contentBrief || !contentBrief.targetAudience) {
      return res.status(400).json({ error: "contentBrief is required with targetAudience" });
    }

    const userId = req.userInfo?._id?.toString() || req.user?._id?.toString();
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    try {
      const outline = await outlineGeneratorService.generateOutline(
        {
          idea,
          contentBrief,
          language: validatedLocale,
        },
        { userId }
      );

      res.json({
        status: "success",
        outline,
      });
    } catch (error) {
      console.error(`[AIController] generateContentStudioOutline error: ${formatSafeError(error)}`);
      res.status(500).json({
        error: error.message || "Failed to generate content outline",
      });
    }
  });

  initController = () => {
    this._router.get( `${this._rootPath}/features`,           AuthMiddleware, this.getFeatures);
    this._router.get( `${this._rootPath}/features/:id`,       AuthMiddleware, this.getFeatureById);
    this._router.post(`${this._rootPath}/planner`,            AuthMiddleware, this.planArticle);
    this._router.post(`${this._rootPath}/writer`,             AuthMiddleware, this.writeArticle);
    this._router.post(`${this._rootPath}/writer/stream`,      AuthMiddleware, this.streamArticle);
    this._router.post(`${this._rootPath}/translate`,          AuthMiddleware, this.translateArticle);
    this._router.post(`${this._rootPath}/structure`,          AuthMiddleware, this.structureArticle);
    this._router.post(`${this._rootPath}/enhance`,            AuthMiddleware, this.enhanceContent);
    this._router.post(`${this._rootPath}/enhance-images`,     AuthMiddleware, this.enhanceImages);
    this._router.post(`${this._rootPath}/publisher/generate`, AuthMiddleware, this.publisherGenerate);
    this._router.post(`${this._rootPath}/publisher`,          AuthMiddleware, this.publishMultiAgent);
    this._router.post(`${this._rootPath}/publisher/cover-image`, AuthMiddleware, this.regeneratePublisherCoverImage);
    this._router.post(`${this._rootPath}/publisher/one-click`,   AuthMiddleware, this.oneClickPublish);
    this._router.post(`${this._rootPath}/internal-link`,        AuthMiddleware, this.processInternalLinks);
    this._router.get( `${this._rootPath}/brand-voice`,          AuthMiddleware, this.getBrandVoices);
    this._router.post(`${this._rootPath}/brand-voice`,         AuthMiddleware, this.createBrandVoice);
    this._router.delete(`${this._rootPath}/brand-voice/:id`,   AuthMiddleware, this.deleteBrandVoice);
    this._router.get( `${this._rootPath}/image/providers`,    AuthMiddleware, this.getImageProviders);
    this._router.post(`${this._rootPath}/image/generate`,     AuthMiddleware, this.generateImage);
    this._router.post(`${this._rootPath}/images/generate`,    AuthMiddleware, this.generateTechnicalIllustration);
    this._router.post(`/ai/images/generate`,                  AuthMiddleware, this.generateTechnicalIllustration);
    this._router.post(`${this._rootPath}/image/edit`,         AuthMiddleware, this.editImage);
    this._router.post(`${this._rootPath}/images/search`,      AuthMiddleware, mediaSearchLimiter, this.searchImages);
    this._router.post(`/ai/images/search`,                    AuthMiddleware, mediaSearchLimiter, this.searchImages);
    this._router.post(`${this._rootPath}/images/batch-search`, AuthMiddleware, mediaSearchLimiter, this.batchSearchImages);
    this._router.post(`/ai/images/batch-search`,               AuthMiddleware, mediaSearchLimiter, this.batchSearchImages);
    this._router.post(`${this._rootPath}/images/import`,      AuthMiddleware, this.importStockImage);
    this._router.post(`/ai/images/import`,                    AuthMiddleware, this.importStockImage);
    this._router.post(`${this._rootPath}/diagram/generate`,   AuthMiddleware, this.generateDiagram);
    this._router.get( `${this._rootPath}/telemetry`,          AdminMiddleware, this.getTelemetry);

    // AI Content Studio
    this._router.post(`${this._rootPath}/content-studio/ideas`, OptionalAuthMiddleware, this.generateContentStudioIdeas);
    this._router.post(`/api/ai/content-studio/ideas`,          OptionalAuthMiddleware, this.generateContentStudioIdeas);
    this._router.post(`${this._rootPath}/content-studio/brief`, OptionalAuthMiddleware, this.generateContentStudioBrief);
    this._router.post(`/api/ai/content-studio/brief`,          OptionalAuthMiddleware, this.generateContentStudioBrief);
    this._router.post(`${this._rootPath}/content-studio/outline`, OptionalAuthMiddleware, this.generateContentStudioOutline);
    this._router.post(`/api/ai/content-studio/outline`,          OptionalAuthMiddleware, this.generateContentStudioOutline);
    this._router.post(`${this._rootPath}/content-studio/intelligence`, OptionalAuthMiddleware, this.getContentStudioIntelligence);
    this._router.post(`/api/ai/content-studio/intelligence`,          OptionalAuthMiddleware, this.getContentStudioIntelligence);

    // Sprint 3: Visual Intelligence, Decision Engine & Batch Pipeline
    this._router.post(`${this._rootPath}/visuals/classify`,       AuthMiddleware, this.classifyVisuals);
    this._router.post(`/ai/visuals/classify`,                     AuthMiddleware, this.classifyVisuals);
    this._router.post(`${this._rootPath}/visuals/batch-generate`, AuthMiddleware, this.batchGenerateVisuals);
    this._router.post(`/ai/visuals/batch-generate`,               AuthMiddleware, this.batchGenerateVisuals);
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
      });

      res.json({
        status: "success",
        data: asset,
      });
    } catch (err) {
      if (err.status === 429 || err.code === "RATE_LIMIT_EXCEEDED") {
        return res.status(429).json({ error: err.message });
      }
      throw err;
    }
  });

  /**
   * POST /ai/visuals/classify
   * POST /ai/v1/visuals/classify
   * Analyzes section heading/content or full markdown article and returns visual recommendations.
   */
  classifyVisuals = asyncHandler(async (req, res) => {
    const { heading, content, markdown, level } = req.body;

    if (markdown && typeof markdown === "string") {
      const sections = visualClassifierService.analyzeArticle(markdown);
      return res.json({
        status: "success",
        total: sections.length,
        data: sections,
      });
    }

    if (!heading || !String(heading).trim()) {
      return res.status(400).json({ error: "heading or markdown is required" });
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
   * POST /ai/visuals/batch-generate
   * POST /ai/v1/visuals/batch-generate
   * Executes batch visual pipeline: skips completed, generates/searches remaining, inserts automatically.
   */
  batchGenerateVisuals = asyncHandler(async (req, res) => {
    const { markdown, preferredStyle, postId } = req.body;

    if (!markdown || !String(markdown).trim()) {
      return res.status(400).json({ error: "markdown is required" });
    }

    const userId = req.userInfo?._id || req.user?._id;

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
    } = req.body;

    if (!actionTaken) {
      return res.status(400).json({ error: "actionTaken is required" });
    }

    const userId = req.userInfo?._id || req.user?._id;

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
        error: err.message,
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

