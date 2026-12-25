const express = require("express");
const { Controller } = require("../core");
const asyncHandler = require("../utils/asyncHandler");
const { AuthMiddleware } = require("../middlewares/auth.middleware");
const { aiTextLimiter } = require("../middlewares/aiRateLimit.middleware");
const { validateSelectableModelId } = require("../ai/config/models");
const { EditingWorkflow, aiFeatureRegistry } = require("../ai");
const {
  AI_INPUT_LIMITS,
  validateRequiredString,
  validateOptionalString,
  verifyPostOwnership,
} = require("../utils/aiInputValidation");

// =============================================================================
//  EDITOR CONTROLLER
//  controllers/editor.controller.js
//
//  API controller exposing inline editor action endpoints.
//  Protected by AuthMiddleware.
//  Uses centralized aiFeatureRegistry for typed validation and telemetry.
// =============================================================================

class EditorController extends Controller {
  _rootPath = "/api/editor";
  _router = express.Router();

  constructor() {
    super();
    this.initController();
  }

  /**
   * POST /api/editor/action
   * Triggers an editor copilot action (continue, improve, example, review, rewrite, etc.)
   * with the given context parameters.
   */
  handleAction = asyncHandler(async (req, res) => {
    const { action, context } = req.body || {};

    const actionErr = validateRequiredString(action, "action", 120);
    if (actionErr) {
      return res.status(400).json({ error: actionErr });
    }

    if (context !== undefined && (typeof context !== "object" || context === null || Array.isArray(context))) {
      return res.status(400).json({ error: "context must be an object" });
    }

    if (context) {
      const textFieldErrors = [
        validateOptionalString(context.selectedText, "context.selectedText", AI_INPUT_LIMITS.LONG_TEXT),
        validateOptionalString(context.fullArticle, "context.fullArticle", AI_INPUT_LIMITS.DOCUMENT_TEXT),
        validateOptionalString(context.articleContent, "context.articleContent", AI_INPUT_LIMITS.DOCUMENT_TEXT),
        validateOptionalString(context.content, "context.content", AI_INPUT_LIMITS.DOCUMENT_TEXT),
        validateOptionalString(context.surroundingText, "context.surroundingText", AI_INPUT_LIMITS.LONG_TEXT),
        validateOptionalString(context.instructions, "context.instructions", AI_INPUT_LIMITS.MEDIUM_TEXT),
        validateOptionalString(context.instruction, "context.instruction", AI_INPUT_LIMITS.MEDIUM_TEXT),
        validateOptionalString(context.title, "context.title", AI_INPUT_LIMITS.SHORT_TEXT),
      ].filter(Boolean);

      if (textFieldErrors.length > 0) {
        return res.status(400).json({ error: textFieldErrors[0] });
      }

      const targetPostId = context.postId || context.articleId;
      if (targetPostId) {
        const ownership = await verifyPostOwnership(targetPostId, req.userInfo?._id);
        if (!ownership.ok) {
          return res.status(ownership.status).json({ error: ownership.error });
        }
      }
    }

    const modelCheck = validateSelectableModelId(req.body.model);
    if (!modelCheck.valid) {
      return res.status(400).json({ error: modelCheck.error });
    }

    // Validate and resolve action against centralized aiFeatureRegistry
    let feature;
    try {
      feature = aiFeatureRegistry.resolve(action.trim());
    } catch (err) {
      return res.status(400).json({
        error: `Invalid editor action "${action}". Must be a registered AI feature.`,
        registeredActions: aiFeatureRegistry.getByCategory("editing").map((f) => f.id),
      });
    }

    const workflow = new EditingWorkflow();

    const targetLocale = (
      req.body.locale ||
      req.body.targetLanguage ||
      req.body.language ||
      (context && (context.targetLanguage || context.locale || context.language)) ||
      req.headers["x-locale"] ||
      "en"
    ).toLowerCase();
    const validatedLocale = ["en", "vi"].includes(targetLocale) ? targetLocale : "en";
    const userId = req.userInfo?._id?.toString();
    const explicitBrandVoice = req.body.brandVoice ?? context?.brandVoice;
    const explicitBrandVoiceId = req.body.brandVoiceId ?? context?.brandVoiceId;

    // Execute the workflow, transferring context and feature telemetry metadata
    const result = await workflow.execute(
      {
        actionId: feature.id,
        payload: {
          ...(context || {}),
          locale: validatedLocale,
          targetLanguage: validatedLocale,
          language: validatedLocale,
        },
      },
      {
        ...(userId && { userId }),
        ...(modelCheck.modelId && { modelOverride: modelCheck.modelId }),
        ...(explicitBrandVoice !== undefined && { brandVoice: explicitBrandVoice }),
        ...(explicitBrandVoiceId !== undefined && { brandVoiceId: explicitBrandVoiceId }),
        context: {
          language: validatedLocale,
          ...(context || {}),
          userId,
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
      data: result,
    });
  });


  initController = () => {
    this._router.post(`${this._rootPath}/action`, AuthMiddleware, aiTextLimiter, this.handleAction);
  };
}

module.exports = EditorController;
