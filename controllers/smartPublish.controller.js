const express = require("express");
const { Controller } = require("../core");
const asyncHandler = require("../utils/asyncHandler");
const { AuthMiddleware, isAdminUser } = require("../middlewares/auth.middleware");
const { aiTextLimiter } = require("../middlewares/aiRateLimit.middleware");
const { Post } = require("../models");
const { BrandVoiceService } = require("../ai");
const { createExecutionContext } = require("../ai/agent");
const { canonicalPublishingPipeline } = require("../ai/workflow/publishingPipeline");

/**
 * =============================================================================
 *  SMART PUBLISH CONTROLLER
 *  controllers/smartPublish.controller.js
 *
 *  Design Decisions:
 *  - Thin controller: validates input, checks ownership, delegates to workflow.
 *  - Returns partial results even when some tasks fail (resilient UX).
 *  - Protected by AuthMiddleware.
 * =============================================================================
 */

class SmartPublishController extends Controller {
  _rootPath = "/api/smart-publish";
  _router = express.Router();

  constructor() {
    super();
    this.initController();
  }

  /**
   * POST /api/smart-publish/fill
   * Triggers the Smart Publish workflow to auto-fill metadata.
   */
  smartFill = asyncHandler(async (req, res) => {
    const { articleId } = req.body;

    if (!articleId) {
      return res.status(400).json({ error: "articleId is required." });
    }

    // 1. Fetch draft post
    const post = await Post.findById(articleId);
    if (!post) {
      return res.status(404).json({
        error: `Article with ID "${articleId}" not found.`,
      });
    }

    // 2. Validate author ownership or verified admin permissions
    const verifiedUserId = req.userInfo._id.toString();
    const isOwner = post.author && post.author.toString() === verifiedUserId;
    if (!isOwner && !isAdminUser(req.userInfo)) {
      return res.status(403).json({
        error: "Access denied. You do not own this article.",
      });
    }

    // 3. Validate content exists
    const content = post.content || post.text || "";
    if (!content.trim()) {
      return res.status(400).json({
        error: "Article has no content. Write content before using Smart Fill.",
      });
    }

    // 4. Validate explicit BrandVoice upfront if supplied
    const resolvedBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: verifiedUserId,
      brandVoice: req.body.brandVoice,
      brandVoiceId: req.body.brandVoiceId,
    });

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());
    const targetLocale = (req.body.language || req.body.locale || req.headers["x-locale"] || "en").toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";

    const execCtx = createExecutionContext({
      verifiedUserId,
      articleId,
      locale: validatedLocale,
      featureId: "smart_publish_fill",
      ...(resolvedBrandVoice !== undefined && { brandVoice: resolvedBrandVoice }),
      signal: abortController.signal,
    });

    // 5. Delegate to canonical publishing pipeline (strictly non-publishing)
    const result = await canonicalPublishingPipeline.runSmartFill(post, execCtx);

    res.json({
      status: "success",
      data: result,
    });
  });

  /**
   * Registers router endpoints.
   */
  initController = () => {
    this._router.post(
      `${this._rootPath}/fill`,
      AuthMiddleware,
      aiTextLimiter,
      this.smartFill
    );
  };
}

module.exports = SmartPublishController;
