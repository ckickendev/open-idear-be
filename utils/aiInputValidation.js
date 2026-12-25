const mongoose = require("mongoose");
const { Post } = require("../models");
const { redactSensitiveText } = require("./sanitizeError");

const AI_INPUT_LIMITS = {
  SHORT_TEXT: 500,          // titles, topics, keywords, slugs, targetAudience
  MEDIUM_TEXT: 4_000,       // instructions, prompts, briefs, descriptions
  LONG_TEXT: 50_000,        // editor selection, outline/plan JSON, single section
  DOCUMENT_TEXT: 250_000,   // full article markdown/HTML
  MAX_ARRAY_ITEMS: 100,     // outline sections, blocks, keywords, etc.
  MAX_IDEAS: 20,            // content-studio idea count
  MAX_VISUAL_BLOCKS: 30,    // batch visual generation blocks
};

const CONTENT_BRIEF_LIMITS = {
  MIN_TARGET_AUDIENCES: 1,
  MAX_TARGET_AUDIENCES: 20,
  MAX_AUDIENCE_ENTRY_LENGTH: 200,
  MAX_TONE_LENGTH: 200,
  MAX_LENGTH_SPEC_LENGTH: 200,
  MAX_CATEGORY_LENGTH: 200,
  MAX_OBJECTIVE_LENGTH: 500,
};

const VALID_IDEA_CONTENT_TYPES = new Set([
  "guide",
  "comparison",
  "tutorial",
  "explainer",
  "listicle",
  "case_study",
  "news",
]);

const VALID_IDEA_DIFFICULTIES = new Set(["beginner", "intermediate", "advanced"]);

const VALID_IDEA_SEARCH_INTENTS = new Set([
  "informational",
  "commercial",
  "transactional",
  "navigational",
]);

/**
 * Validates that a required string field is present, non-empty, and within maxLen.
 * Returns an error message string if invalid, or null if valid.
 */
function validateRequiredString(value, fieldName, maxLen = AI_INPUT_LIMITS.MEDIUM_TEXT) {
  if (typeof value !== "string" || !value.trim()) {
    return `${fieldName} is required and must be a non-empty string`;
  }
  if (value.length > maxLen) {
    return `${fieldName} exceeds maximum length of ${maxLen} characters`;
  }
  return null;
}

/**
 * Validates an optional string field if provided (must be a string within maxLen).
 * Returns an error message string if invalid, or null if valid/absent.
 */
function validateOptionalString(value, fieldName, maxLen = AI_INPUT_LIMITS.MEDIUM_TEXT) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    return `${fieldName} must be a string`;
  }
  if (value.length > maxLen) {
    return `${fieldName} exceeds maximum length of ${maxLen} characters`;
  }
  return null;
}

/**
 * Validates an array field length if provided (or required).
 */
function validateArrayBounds(value, fieldName, { required = false, min = 0, max = AI_INPUT_LIMITS.MAX_ARRAY_ITEMS } = {}) {
  if (value === undefined || value === null) {
    return required ? `${fieldName} is required and must be an array` : null;
  }
  if (!Array.isArray(value)) {
    return `${fieldName} must be an array`;
  }
  if (value.length < min) {
    return `${fieldName} must contain at least ${min} item(s)`;
  }
  if (value.length > max) {
    return `${fieldName} exceeds maximum limit of ${max} items`;
  }
  return null;
}

/**
 * Validates that a value is a valid MongoDB ObjectId string.
 */
function isValidObjectId(id) {
  if (!id) return false;
  return mongoose.Types.ObjectId.isValid(String(id));
}

/**
 * Verifies that the given postId exists and belongs to userId.
 * Returns { ok: true, post } or { ok: false, status, error }.
 */
async function verifyPostOwnership(postId, userId) {
  if (!userId) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (!isValidObjectId(postId)) {
    return { ok: false, status: 400, error: "Invalid postId format" };
  }
  const post = await Post.findById(postId).select("_id author");
  if (!post) {
    return { ok: false, status: 404, error: "Article not found" };
  }
  if (!post.author || post.author.toString() !== userId.toString()) {
    return { ok: false, status: 403, error: "Forbidden: You do not own this article" };
  }
  return { ok: true, post };
}

/**
 * Produces a safe, redacted error message suitable for HTTP error responses.
 */
function getSafeErrorMessage(err, fallback = "An unexpected error occurred") {
  if (!err) return fallback;
  const raw = typeof err === "string" ? err : err.message;
  if (!raw || typeof raw !== "string") return fallback;
  const redacted = redactSensitiveText(raw);
  // Prevent leaking stack traces or multi-line internal dumps
  const firstLine = redacted.split("\n")[0].trim();
  return firstLine || fallback;
}

/**
 * Validates a required array of non-empty strings without coercing non-string values.
 * Trims entries, enforces array length bounds and per-entry character limits, and preserves order.
 * Returns { ok: true, values: string[] } or { ok: false, error: string }.
 */
function validateRequiredStringArray(
  value,
  fieldName,
  {
    minItems = CONTENT_BRIEF_LIMITS.MIN_TARGET_AUDIENCES,
    maxItems = CONTENT_BRIEF_LIMITS.MAX_TARGET_AUDIENCES,
    maxItemLength = CONTENT_BRIEF_LIMITS.MAX_AUDIENCE_ENTRY_LENGTH,
  } = {}
) {
  if (value === undefined || value === null) {
    return {
      ok: false,
      error: `${fieldName} is required and must be an array of non-empty strings`,
    };
  }
  if (!Array.isArray(value)) {
    return {
      ok: false,
      error: `${fieldName} must be an array of non-empty strings`,
    };
  }
  if (value.length < minItems) {
    return {
      ok: false,
      error: `${fieldName} must contain at least ${minItems} item(s)`,
    };
  }
  if (value.length > maxItems) {
    return {
      ok: false,
      error: `${fieldName} exceeds maximum limit of ${maxItems} items`,
    };
  }

  const normalized = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string") {
      return {
        ok: false,
        error: `${fieldName}[${i}] must be a non-empty string`,
      };
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: `${fieldName}[${i}] must be a non-empty string`,
      };
    }
    if (trimmed.length > maxItemLength) {
      return {
        ok: false,
        error: `${fieldName}[${i}] exceeds maximum length of ${maxItemLength} characters`,
      };
    }
    normalized.push(trimmed);
  }

  return { ok: true, values: normalized };
}

/**
 * Validates an optional non-empty string field when provided, or returns `defaultValue` when omitted (`undefined`).
 * Rejects `null`, empty/whitespace strings, non-strings, and strings exceeding `maxLen`.
 */
function validateProvidedOrDefaultString(value, fieldName, maxLen, defaultValue) {
  if (value === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (typeof value !== "string") {
    return { ok: false, error: `${fieldName} must be a non-empty string` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: `${fieldName} must be a non-empty string` };
  }
  if (trimmed.length > maxLen) {
    return {
      ok: false,
      error: `${fieldName} exceeds maximum length of ${maxLen} characters`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates and normalizes the canonical ContentBrief payload shared across frontend and backend (`S2-INT-03`).
 * Preserves `targetAudience` strictly as `string[]` (never coercing strings or objects).
 */
function validateAndNormalizeContentBrief(rawBrief, fallbackCategory = "General") {
  if (!rawBrief || typeof rawBrief !== "object" || Array.isArray(rawBrief)) {
    return {
      ok: false,
      error: "contentBrief is required with targetAudience",
    };
  }

  const audienceCheck = validateRequiredStringArray(
    rawBrief.targetAudience,
    "contentBrief.targetAudience",
    {
      minItems: CONTENT_BRIEF_LIMITS.MIN_TARGET_AUDIENCES,
      maxItems: CONTENT_BRIEF_LIMITS.MAX_TARGET_AUDIENCES,
      maxItemLength: CONTENT_BRIEF_LIMITS.MAX_AUDIENCE_ENTRY_LENGTH,
    }
  );
  if (!audienceCheck.ok) {
    return audienceCheck;
  }

  const safeFallbackCategory =
    typeof fallbackCategory === "string" && fallbackCategory.trim()
      ? fallbackCategory.trim().slice(0, CONTENT_BRIEF_LIMITS.MAX_CATEGORY_LENGTH)
      : "General";

  const toneCheck = validateProvidedOrDefaultString(
    rawBrief.tone,
    "contentBrief.tone",
    CONTENT_BRIEF_LIMITS.MAX_TONE_LENGTH,
    "Technical"
  );
  if (!toneCheck.ok) return toneCheck;

  const lengthCheck = validateProvidedOrDefaultString(
    rawBrief.length,
    "contentBrief.length",
    CONTENT_BRIEF_LIMITS.MAX_LENGTH_SPEC_LENGTH,
    "Medium — 1,500–2,500 words"
  );
  if (!lengthCheck.ok) return lengthCheck;

  const categoryCheck = validateProvidedOrDefaultString(
    rawBrief.category,
    "contentBrief.category",
    CONTENT_BRIEF_LIMITS.MAX_CATEGORY_LENGTH,
    safeFallbackCategory
  );
  if (!categoryCheck.ok) return categoryCheck;

  const objectiveCheck = validateProvidedOrDefaultString(
    rawBrief.objective,
    "contentBrief.objective",
    CONTENT_BRIEF_LIMITS.MAX_OBJECTIVE_LENGTH,
    "Educate"
  );
  if (!objectiveCheck.ok) return objectiveCheck;

  // Loaded here because this file is also used where TypeScript is not registered
  const { ContentBriefSchema } = require("../ai/content-studio/schemas");
  const planning = {};
  for (const [key, schema] of [["format", ContentBriefSchema.shape.format], ["angle", ContentBriefSchema.shape.angle], ["authorInput", ContentBriefSchema.shape.authorInput]]) {
    if (rawBrief[key] === undefined || rawBrief[key] === null || rawBrief[key] === "") continue;
    const parsed = schema.safeParse(rawBrief[key]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `${["contentBrief", key, ...issue.path].join(".")}: ${issue.message}` };
    }
    planning[key] = parsed.data;
  }

  return {
    ok: true,
    brief: {
      targetAudience: audienceCheck.values,
      tone: toneCheck.value,
      length: lengthCheck.value,
      category: categoryCheck.value,
      objective: objectiveCheck.value,
      ...planning,
    },
  };
}

/**
 * Validates and normalizes a ContentIdea payload for Content Studio Brief / Outline routes.
 * Requires at least `idea.title` (non-empty string <= 500 chars) and validates optional fields strictly.
 */
function validateAndNormalizeContentIdea(rawIdea) {
  if (!rawIdea || typeof rawIdea !== "object" || Array.isArray(rawIdea)) {
    return {
      ok: false,
      error: "idea is required with at least a title",
    };
  }

  const titleErr = validateRequiredString(rawIdea.title, "idea.title", AI_INPUT_LIMITS.SHORT_TEXT);
  if (titleErr) {
    return { ok: false, error: titleErr };
  }
  const cleanTitle = rawIdea.title.trim();

  const optionalStrChecks = [
    [rawIdea.id, "idea.id", 120],
    [rawIdea.hook, "idea.hook", AI_INPUT_LIMITS.MEDIUM_TEXT],
    [rawIdea.category, "idea.category", CONTENT_BRIEF_LIMITS.MAX_CATEGORY_LENGTH],
    [rawIdea.targetAudience, "idea.targetAudience", AI_INPUT_LIMITS.SHORT_TEXT],
  ];
  for (const [val, name, maxLen] of optionalStrChecks) {
    if (val !== undefined && val !== null) {
      if (typeof val !== "string") {
        return { ok: false, error: `${name} must be a string` };
      }
      if (val.trim().length > maxLen) {
        return { ok: false, error: `${name} exceeds maximum length of ${maxLen} characters` };
      }
    }
  }

  let contentType = "guide";
  if (rawIdea.contentType !== undefined && rawIdea.contentType !== null && rawIdea.contentType !== "") {
    if (typeof rawIdea.contentType !== "string" || !VALID_IDEA_CONTENT_TYPES.has(rawIdea.contentType.trim())) {
      return {
        ok: false,
        error: `idea.contentType must be one of: ${Array.from(VALID_IDEA_CONTENT_TYPES).join(", ")}`,
      };
    }
    contentType = rawIdea.contentType.trim();
  }

  let difficulty = "intermediate";
  if (rawIdea.difficulty !== undefined && rawIdea.difficulty !== null && rawIdea.difficulty !== "") {
    if (typeof rawIdea.difficulty !== "string" || !VALID_IDEA_DIFFICULTIES.has(rawIdea.difficulty.trim())) {
      return {
        ok: false,
        error: `idea.difficulty must be one of: ${Array.from(VALID_IDEA_DIFFICULTIES).join(", ")}`,
      };
    }
    difficulty = rawIdea.difficulty.trim();
  }

  let searchIntent = "informational";
  if (rawIdea.searchIntent !== undefined && rawIdea.searchIntent !== null && rawIdea.searchIntent !== "") {
    if (typeof rawIdea.searchIntent !== "string" || !VALID_IDEA_SEARCH_INTENTS.has(rawIdea.searchIntent.trim())) {
      return {
        ok: false,
        error: `idea.searchIntent must be one of: ${Array.from(VALID_IDEA_SEARCH_INTENTS).join(", ")}`,
      };
    }
    searchIntent = rawIdea.searchIntent.trim();
  }

  let keywords = [];
  if (rawIdea.keywords !== undefined && rawIdea.keywords !== null) {
    const kwBoundsErr = validateArrayBounds(rawIdea.keywords, "idea.keywords", { max: 50 });
    if (kwBoundsErr) {
      return { ok: false, error: kwBoundsErr };
    }
    for (let i = 0; i < rawIdea.keywords.length; i++) {
      const kw = rawIdea.keywords[i];
      if (typeof kw !== "string") {
        return { ok: false, error: `idea.keywords[${i}] must be a string` };
      }
      const trimmedKw = kw.trim();
      if (trimmedKw.length > 100) {
        return { ok: false, error: `idea.keywords[${i}] exceeds maximum length of 100 characters` };
      }
      if (trimmedKw) {
        keywords.push(trimmedKw);
      }
    }
  }

  return {
    ok: true,
    idea: {
      ...rawIdea,
      id: typeof rawIdea.id === "string" && rawIdea.id.trim() ? rawIdea.id.trim() : "idea-1",
      title: cleanTitle,
      hook: typeof rawIdea.hook === "string" && rawIdea.hook.trim() ? rawIdea.hook.trim() : cleanTitle,
      contentType,
      category:
        typeof rawIdea.category === "string" && rawIdea.category.trim()
          ? rawIdea.category.trim()
          : "General",
      targetAudience:
        typeof rawIdea.targetAudience === "string" && rawIdea.targetAudience.trim()
          ? rawIdea.targetAudience.trim()
          : "General readers",
      difficulty,
      searchIntent,
      keywords,
    },
  };
}

module.exports = {
  AI_INPUT_LIMITS,
  CONTENT_BRIEF_LIMITS,
  validateRequiredString,
  validateOptionalString,
  validateArrayBounds,
  validateRequiredStringArray,
  validateAndNormalizeContentBrief,
  validateAndNormalizeContentIdea,
  isValidObjectId,
  verifyPostOwnership,
  getSafeErrorMessage,
};
