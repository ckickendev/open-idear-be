const mongoose = require("mongoose");
const sanitizeHtmlLib = require("sanitize-html");
const { BadRequestException } = require("../exceptions");

/**
 * Safe public projection for populated User / Author references on public APIs (S2-INT-02).
 * Never include `email`, `password`, `role`, tokens, or account flags in public projections.
 */
const PUBLIC_AUTHOR_SELECT = "username name avatar avatarUrl";

const ALLOWED_TIPTAP_NODE_TYPES = new Set([
  "image-placeholder",
  "product-card",
  "product-embed",
]);

const SAFE_COLOR_REGEX =
  /^(?:#[0-9a-fA-F]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|hsl\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*\)|[a-zA-Z]{3,20})$/;

const SAFE_TEXT_ALIGN_REGEX = /^(?:left|right|center|justify)$/;
const SAFE_HASH_ANCHOR_REGEX = /^#[A-Za-z0-9_.:-]+$/;

/**
 * Canonical HTML tags emitted by TipTap / ProseMirror rich editor.
 * Used to distinguish authoritative HTML documents from plain-text or Markdown strings
 * so rich HTML (even containing `# bash comments` inside `<pre><code>`) is never misclassified as Markdown.
 */
const RICH_HTML_TAG_REGEX =
  /<(?:p|h[1-6]|ul|ol|li|blockquote|pre|code|table|thead|tbody|tr|th|td|img|a|strong|em|u|s|div|figure|figcaption|hr)\b[^>]*>/i;

const BLOCKED_URL_PROTOCOLS = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
]);

const SENSITIVE_AI_CONTEXT_KEY_REGEX =
  /api[_-]?key|secret|token|password|passwd|authorization|cookie|credential|system[_-]?prompt|system[_-]?instruction|prompt[_-]?override/i;

const SECRET_VALUE_REGEX =
  /(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{10,})/gi;

const LEGACY_AI_CONTEXT_TOP_KEYS = new Set([
  "plannerOutput",
  "writerOutput",
  "growthResults",
  "generation",
]);

const SPRINT4_AI_CONTEXT_REPORT_KEYS = new Set([
  "researchReport",
  "factCheckReport",
  "aeoReport",
  "reviewRequired",
]);

const ALLOWED_AI_CONTEXT_TOP_KEYS = new Set([
  ...LEGACY_AI_CONTEXT_TOP_KEYS,
  ...SPRINT4_AI_CONTEXT_REPORT_KEYS,
]);

let _sprint4ValidatorsCache = null;
function getSprint4ReportValidators() {
  if (!_sprint4ValidatorsCache) {
    const {
      validateResearchReport,
      factCheckValidationService,
      validateAEOReport,
    } = require("../ai/research");
    _sprint4ValidatorsCache = {
      validateResearchReport,
      factCheckValidationService,
      validateAEOReport,
    };
  }
  return _sprint4ValidatorsCache;
}

const MAX_URL_LENGTH = 2048;
const MAX_AI_CONTEXT_DEPTH = 5;
const MAX_AI_CONTEXT_ARRAY_LENGTH = 50;
const MAX_AI_CONTEXT_STRING_LENGTH = 2000;
const MAX_AI_CONTEXT_BYTES = 65536;

/**
 * Checks whether a value is a plain key-value object.
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Returns true if the given string contains canonical HTML block/inline/TipTap tags.
 * @param {unknown} value
 * @returns {boolean}
 */
function isRichHtmlContent(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return RICH_HTML_TAG_REGEX.test(trimmed);
}

/**
 * Converts HTML or Markdown content into normalized plain text for readtime and text indexing.
 * @param {unknown} value
 * @returns {string}
 */
function stripHtmlToPlainText(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";

  return trimmed
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-zA-Z0-9_-]*/g, " "))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Calculates reading time in whole minutes using 225 wpm baseline.
 * Returns 0 when text is empty, and at least 1 minute for non-empty content.
 * @param {unknown} text
 * @returns {number}
 */
function calculateReadTime(text) {
  const plain = typeof text === "string" ? text.trim() : "";
  if (!plain) return 0;
  const wordCount = plain.split(/\s+/).filter(Boolean).length;
  if (wordCount === 0) return 0;
  return Math.max(1, Math.ceil(wordCount / 225));
}

/**
 * Validates that a URL uses an allowed protocol (https:, http:, or safe root-relative /...).
 * Rejects javascript:, data:, vbscript:, file:, blob:, protocol-relative //, and control characters.
 * @param {unknown} rawUrl
 * @param {{ allowEmpty?: boolean }} [options]
 * @returns {{ valid: boolean, value: string, error?: string }}
 */
function validateSafeHttpOrRelativeUrl(rawUrl, options = {}) {
  const allowEmpty = options.allowEmpty !== false;

  if (rawUrl === undefined || rawUrl === null || rawUrl === "") {
    return allowEmpty
      ? { valid: true, value: "" }
      : { valid: false, value: "", error: "URL cannot be empty" };
  }

  if (typeof rawUrl !== "string") {
    return { valid: false, value: "", error: "URL must be a string" };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return allowEmpty
      ? { valid: true, value: "" }
      : { valid: false, value: "", error: "URL cannot be empty" };
  }

  if (trimmed.length > MAX_URL_LENGTH) {
    return { valid: false, value: "", error: "URL exceeds maximum length" };
  }

  // Reject ASCII control characters anywhere in URL
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { valid: false, value: "", error: "Invalid control characters in URL" };
  }

  // Normalized representation to detect obfuscated scheme protocols like "java\tscript:"
  const normalizedSchemeProbe = trimmed.replace(/\s+/g, "").toLowerCase();
  for (const blocked of BLOCKED_URL_PROTOCOLS) {
    if (normalizedSchemeProbe.startsWith(blocked)) {
      return { valid: false, value: "", error: `Disallowed URL protocol: ${blocked}` };
    }
  }

  // Disallow protocol-relative "//evil.com"
  if (trimmed.startsWith("//")) {
    return { valid: false, value: "", error: "Protocol-relative URLs are not allowed" };
  }

  // Allow safe root-relative path "/uploads/..."
  if (trimmed.startsWith("/")) {
    return { valid: true, value: trimmed };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return {
        valid: false,
        value: "",
        error: `Unsupported URL protocol "${parsed.protocol}"`,
      };
    }
    return { valid: true, value: trimmed };
  } catch {
    return { valid: false, value: "", error: "Malformed URL" };
  }
}

/**
 * Validates cover image URLs using strict HTTP(S) or root-relative path rules.
 * @param {unknown} rawUrl
 * @param {{ allowEmpty?: boolean }} [options]
 * @returns {{ valid: boolean, value: string, error?: string }}
 */
function validateSafeImageUrl(rawUrl, options = {}) {
  return validateSafeHttpOrRelativeUrl(rawUrl, options);
}

/**
 * Validates canonical SEO URLs using the same safe URL protocol rules.
 * @param {unknown} rawUrl
 * @returns {{ valid: boolean, value: string, error?: string }}
 */
function validateSafeCanonicalUrl(rawUrl) {
  return validateSafeHttpOrRelativeUrl(rawUrl, { allowEmpty: true });
}

/**
 * Recursively sanitizes values stored inside aiContext:
 * strips sensitive keys, redacts secret/bearer patterns, and caps depth/array/string sizes.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function sanitizeAiContextValue(value, depth = 0) {
  if (depth > MAX_AI_CONTEXT_DEPTH) {
    return undefined;
  }

  if (value === null || typeof value === "boolean" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value)) return undefined;
    return value;
  }

  if (typeof value === "string") {
    const redacted = value.replace(SECRET_VALUE_REGEX, "[REDACTED]");
    return redacted.length > MAX_AI_CONTEXT_STRING_LENGTH
      ? redacted.slice(0, MAX_AI_CONTEXT_STRING_LENGTH)
      : redacted;
  }

  if (Array.isArray(value)) {
    const sanitizedArr = [];
    for (let i = 0; i < value.length && i < MAX_AI_CONTEXT_ARRAY_LENGTH; i++) {
      const item = sanitizeAiContextValue(value[i], depth + 1);
      if (item !== undefined) {
        sanitizedArr.push(item);
      }
    }
    return sanitizedArr;
  }

  if (isPlainObject(value)) {
    const out = {};
    for (const [key, rawVal] of Object.entries(value)) {
      if (SENSITIVE_AI_CONTEXT_KEY_REGEX.test(key)) {
        continue;
      }
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      const sanitizedVal = sanitizeAiContextValue(rawVal, depth + 1);
      if (sanitizedVal !== undefined) {
        out[key] = sanitizedVal;
      }
    }
    return out;
  }

  return undefined;
}

/**
 * Redacts secret/bearer patterns and rejects forbidden keys or excessive depth
 * inside already schema-validated Sprint 4 reports without truncating valid
 * schema-bounded strings (e.g. 4000-char source excerpts).
 */
function redactValidatedReportTree(value, depth = 0, maxDepth = 8) {
  if (depth > maxDepth) {
    throw new BadRequestException("aiContext report exceeds maximum allowed nesting depth");
  }
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new BadRequestException("aiContext report contains non-finite numeric value");
    }
    return value;
  }
  if (typeof value === "string") {
    return value.replace(SECRET_VALUE_REGEX, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValidatedReportTree(item, depth + 1, maxDepth));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, rawVal] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      if (SENSITIVE_AI_CONTEXT_KEY_REGEX.test(key)) {
        throw new BadRequestException(`Forbidden sensitive key "${key}" in aiContext report`);
      }
      out[key] = redactValidatedReportTree(rawVal, depth + 1, maxDepth);
    }
    return out;
  }
  throw new BadRequestException("aiContext report contains non-serializable value");
}

/**
 * Sanitizes incoming aiContext object for persistence on Post and PostTranslation.
 * Returns undefined when omitted so callers do not wipe existing data; returns null on explicit clear.
 *
 * Sprint 4 (S4-INT-01.3):
 * - Validates `researchReport`, `factCheckReport`, `aeoReport` against their authoritative
 *   Zod contracts (`validateResearchReport`, `factCheckValidationService.validateReport`, `validateAEOReport`).
 * - Explicitly distinguishes absent (`undefined`) reports from invalid reports: invalid reports
 *   throw `BadRequestException` (HTTP 400) rather than being silently dropped or converted.
 * - Enforces `MAX_AI_CONTEXT_BYTES` (64 KB) without ever silently discarding Sprint 4 reports.
 *
 * @param {unknown} aiContext
 * @returns {Record<string, any> | null | undefined}
 */
function sanitizeAiContext(aiContext) {
  if (aiContext === undefined) return undefined;
  if (aiContext === null) return null;
  if (!isPlainObject(aiContext)) return undefined;

  const filtered = {};
  for (const key of LEGACY_AI_CONTEXT_TOP_KEYS) {
    if (aiContext[key] !== undefined) {
      const cleaned = sanitizeAiContextValue(aiContext[key], 1);
      if (cleaned !== undefined) {
        filtered[key] = cleaned;
      }
    }
  }

  const hasSprint4Fields =
    aiContext.researchReport !== undefined ||
    aiContext.factCheckReport !== undefined ||
    aiContext.aeoReport !== undefined ||
    aiContext.reviewRequired !== undefined;

  if (hasSprint4Fields) {
    const {
      validateResearchReport,
      factCheckValidationService,
      validateAEOReport,
    } = getSprint4ReportValidators();

    if (aiContext.researchReport !== undefined && aiContext.researchReport !== null) {
      if (!isPlainObject(aiContext.researchReport)) {
        throw new BadRequestException("Invalid aiContext.researchReport: must be a valid ResearchReport object");
      }
      const redactedResearch = redactValidatedReportTree(aiContext.researchReport);
      try {
        filtered.researchReport = validateResearchReport(redactedResearch);
      } catch (err) {
        throw new BadRequestException(
          `Invalid aiContext.researchReport: ${err && err.message ? err.message : "schema validation failed"}`
        );
      }
    }

    if (aiContext.factCheckReport !== undefined && aiContext.factCheckReport !== null) {
      if (!isPlainObject(aiContext.factCheckReport)) {
        throw new BadRequestException("Invalid aiContext.factCheckReport: must be a valid FactCheckReport object");
      }
      const redactedFactCheck = redactValidatedReportTree(aiContext.factCheckReport);
      try {
        const validatedFc = factCheckValidationService.validateReport(
          redactedFactCheck,
          filtered.researchReport
        );
        // Even when researchReport is omitted, supported/contradicted claims must cite >= 1 sourceId
        for (const claim of validatedFc.claims) {
          if (
            (claim.classification === "supported" || claim.classification === "contradicted") &&
            (!Array.isArray(claim.sourceIds) || claim.sourceIds.length === 0)
          ) {
            throw new Error(
              `claim "${claim.claimId}" cannot be marked "${claim.classification}" without valid sourceIds`
            );
          }
        }
        filtered.factCheckReport = validatedFc;
      } catch (err) {
        throw new BadRequestException(
          `Invalid aiContext.factCheckReport: ${err && err.message ? err.message : "schema validation failed"}`
        );
      }
    }

    if (aiContext.aeoReport !== undefined && aiContext.aeoReport !== null) {
      if (!isPlainObject(aiContext.aeoReport)) {
        throw new BadRequestException("Invalid aiContext.aeoReport: must be a valid AEOReport object");
      }
      const redactedAeo = redactValidatedReportTree(aiContext.aeoReport);
      try {
        filtered.aeoReport = validateAEOReport(redactedAeo);
      } catch (err) {
        throw new BadRequestException(
          `Invalid aiContext.aeoReport: ${err && err.message ? err.message : "schema validation failed"}`
        );
      }
    }

    if (aiContext.reviewRequired !== undefined && aiContext.reviewRequired !== null) {
      if (typeof aiContext.reviewRequired !== "boolean") {
        throw new BadRequestException("Invalid aiContext.reviewRequired: must be a boolean");
      }
      // Never allow reviewRequired to clear an active FactCheckReport review requirement
      filtered.reviewRequired = Boolean(
        aiContext.reviewRequired || (filtered.factCheckReport && filtered.factCheckReport.reviewRequired)
      );
    } else if (filtered.factCheckReport) {
      filtered.reviewRequired = Boolean(filtered.factCheckReport.reviewRequired);
    }
  }

  // Enforce serialized size budget (64KB)
  let serialized = JSON.stringify(filtered);
  if (Buffer.byteLength(serialized, "utf8") > MAX_AI_CONTEXT_BYTES) {
    const hasPersistedReports = Boolean(
      filtered.researchReport || filtered.factCheckReport || filtered.aeoReport
    );

    if (hasPersistedReports) {
      // Compact optional legacy growthResults/verbose plannerOutput & long source extractedContent first,
      // NEVER discarding any Sprint 4 report or claim/issue entry.
      const compactWithReports = {};
      if (filtered.generation) compactWithReports.generation = filtered.generation;
      if (filtered.writerOutput) compactWithReports.writerOutput = filtered.writerOutput;
      if (filtered.plannerOutput) {
        compactWithReports.plannerOutput = {
          source: filtered.plannerOutput.source,
          topic: filtered.plannerOutput.topic,
          ideaTitle: filtered.plannerOutput.ideaTitle || filtered.plannerOutput.title,
          hook: filtered.plannerOutput.hook,
          contentType: filtered.plannerOutput.contentType,
        };
      }
      if (filtered.researchReport) {
        const { validateResearchReport } = getSprint4ReportValidators();
        const trimmedSources = filtered.researchReport.sources.map((s) => ({
          ...s,
          ...(typeof s.extractedContent === "string"
            ? { extractedContent: s.extractedContent.slice(0, 600) }
            : {}),
        }));
        compactWithReports.researchReport = validateResearchReport({
          ...filtered.researchReport,
          sources: trimmedSources,
        });
      }
      if (filtered.factCheckReport) compactWithReports.factCheckReport = filtered.factCheckReport;
      if (filtered.aeoReport) compactWithReports.aeoReport = filtered.aeoReport;
      if (filtered.reviewRequired !== undefined) {
        compactWithReports.reviewRequired = filtered.reviewRequired;
      }

      const compactBytes = Buffer.byteLength(JSON.stringify(compactWithReports), "utf8");
      if (compactBytes > MAX_AI_CONTEXT_BYTES) {
        throw new BadRequestException(
          `aiContext exceeds maximum allowed size (${compactBytes} > ${MAX_AI_CONTEXT_BYTES} bytes)`
        );
      }
      return compactWithReports;
    }

    // Legacy compaction (when no Sprint 4 reports are attached)
    const compact = {};
    if (filtered.generation) compact.generation = filtered.generation;
    if (filtered.writerOutput) compact.writerOutput = filtered.writerOutput;
    if (filtered.plannerOutput) {
      compact.plannerOutput = {
        topic: filtered.plannerOutput.topic,
        ideaTitle: filtered.plannerOutput.ideaTitle || filtered.plannerOutput.title,
        hook: filtered.plannerOutput.hook,
        contentType: filtered.plannerOutput.contentType,
      };
    }
    serialized = JSON.stringify(compact);
    if (Buffer.byteLength(serialized, "utf8") > MAX_AI_CONTEXT_BYTES) {
      return compact.generation ? { generation: compact.generation } : {};
    }
    return compact;
  }

  return filtered;
}

/**
 * Normalizes SEO metadata for Post and PostTranslation.
 * Returns undefined if omitted; returns cleared SEO object on explicit null.
 * Throws BadRequestException if canonicalUrl has an invalid protocol.
 * @param {unknown} seo
 * @param {string} [fallbackDescription]
 * @returns {Record<string, any> | undefined}
 */
function normalizeSeoMetadata(seo, fallbackDescription) {
  if (seo === undefined) return undefined;
  if (seo === null) {
    return {
      metaTitle: "",
      metaDescription: "",
      keywords: [],
      canonicalUrl: "",
    };
  }
  if (!isPlainObject(seo)) {
    throw new BadRequestException("seo metadata must be an object");
  }

  const normalized = {};

  if (seo.metaTitle !== undefined) {
    normalized.metaTitle = String(seo.metaTitle || "").trim().slice(0, 160);
  }

  if (seo.metaDescription !== undefined) {
    normalized.metaDescription = String(seo.metaDescription || "").trim().slice(0, 320);
  } else if (typeof fallbackDescription === "string" && fallbackDescription.trim()) {
    normalized.metaDescription = fallbackDescription.trim().slice(0, 320);
  }

  if (seo.keywords !== undefined) {
    const rawKeywords = Array.isArray(seo.keywords)
      ? seo.keywords
      : typeof seo.keywords === "string"
        ? seo.keywords.split(",")
        : [];
    const unique = [];
    const seen = new Set();
    for (const item of rawKeywords) {
      const kw = String(item || "").trim().slice(0, 64);
      if (kw && !seen.has(kw.toLowerCase())) {
        seen.add(kw.toLowerCase());
        unique.push(kw);
      }
      if (unique.length >= 25) break;
    }
    normalized.keywords = unique;
  }

  if (seo.canonicalUrl !== undefined) {
    const check = validateSafeCanonicalUrl(seo.canonicalUrl);
    if (!check.valid) {
      throw new BadRequestException(`Invalid seo.canonicalUrl: ${check.error}`);
    }
    normalized.canonicalUrl = check.value;
  }

  if (isPlainObject(seo.schemaOrg)) {
    normalized.schemaOrg = sanitizeAiContextValue(seo.schemaOrg, 1);
  }

  return normalized;
}

/**
 * The credit a cover's licence asks for: author, licence and a link to the source.
 * @param {unknown} image
 * @returns {{ author?: string, license?: string, attributionUrl?: string }} only the fields that have a value
 */
function pickCoverCredit(image) {
  if (!isPlainObject(image)) return {};
  const text = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const author = text(image.author, 200);
  const license = text(image.license, 80);
  const attributionUrl = sanitizeSafeHtmlUrl(image.attributionUrl);
  return {
    ...(author && { author }),
    ...(license && { license }),
    ...(/^https?:\/\//i.test(attributionUrl) && { attributionUrl }),
  };
}

/**
 * The public `image` of a post whose cover is a URL in its hero instead of a Media document.
 * @param {Array<Record<string, any> | null | undefined>} heroes the first one with a picture is used
 * @param {string} [title] used when the picture has no alt text
 * @returns {{ url: string, description: string, author?: string, license?: string, attributionUrl?: string } | null}
 */
function coverFromHero(heroes, title = "") {
  const image = heroes.map((hero) => hero?.image).find((candidate) => candidate?.src);
  if (!image) return null;
  return { url: image.src, description: image.alt || title, ...pickCoverCredit(image) };
}

/**
 * Validates and reconciles `hero` and `image` cover metadata without assigning URLs to `Post.image` ObjectId.
 * Throws BadRequestException on unsafe URL protocols.
 *
 * @param {unknown} heroInput
 * @param {unknown} imageInput
 * @param {string} [fallbackTitle]
 * @returns {{
 *   hasUpdates: boolean,
 *   clearImage: boolean,
 *   mediaObjectId?: string,
 *   coverImageUrl?: string,
 *   heroObj?: Record<string, any>,
 *   background?: string,
 * }}
 */
function normalizeHeroMetadata(heroInput, imageInput, fallbackTitle = "") {
  const hasHero = heroInput !== undefined;
  const hasImage = imageInput !== undefined;

  if (!hasHero && !hasImage) {
    return { hasUpdates: false, clearImage: false };
  }

  if (hasHero && heroInput !== null && !isPlainObject(heroInput)) {
    throw new BadRequestException("hero metadata must be an object");
  }

  let clearImage = false;
  let mediaObjectId;
  let coverImageUrl;

  if (hasImage) {
    if (imageInput === null || imageInput === "") {
      clearImage = true;
      coverImageUrl = "";
    } else if (isPlainObject(imageInput)) {
      if (imageInput._id && mongoose.Types.ObjectId.isValid(imageInput._id)) {
        mediaObjectId = String(imageInput._id);
      }
      if (imageInput.url !== undefined) {
        const urlCheck = validateSafeImageUrl(imageInput.url);
        if (!urlCheck.valid) {
          throw new BadRequestException(`Invalid cover image URL: ${urlCheck.error}`);
        }
        coverImageUrl = urlCheck.value;
        if (!coverImageUrl) clearImage = true;
      }
    } else if (typeof imageInput === "string") {
      if (mongoose.Types.ObjectId.isValid(imageInput)) {
        mediaObjectId = imageInput;
      } else {
        const urlCheck = validateSafeImageUrl(imageInput);
        if (!urlCheck.valid) {
          throw new BadRequestException(`Invalid cover image URL: ${urlCheck.error}`);
        }
        coverImageUrl = urlCheck.value;
      }
    } else {
      throw new BadRequestException("Invalid image format");
    }
  }

  let heroObj;
  if (hasHero && heroInput === null) {
    clearImage = true;
    coverImageUrl = "";
    heroObj = {
      title: fallbackTitle || "",
      subtitle: "",
      image: { src: "", alt: "" },
    };
  } else if (isPlainObject(heroInput) || coverImageUrl !== undefined) {
    const srcHero = isPlainObject(heroInput) ? heroInput : {};
    const nextHero = {};
    if (srcHero.title !== undefined) nextHero.title = String(srcHero.title || "").trim().slice(0, 300);
    if (srcHero.subtitle !== undefined) nextHero.subtitle = String(srcHero.subtitle || "").trim().slice(0, 600);
    if (srcHero.category !== undefined) nextHero.category = String(srcHero.category || "").trim().slice(0, 120);
    if (srcHero.readingTime !== undefined) nextHero.readingTime = String(srcHero.readingTime || "").trim().slice(0, 60);
    if (srcHero.background !== undefined) nextHero.background = String(srcHero.background || "").trim().slice(0, 200);

    let resolvedSrc = coverImageUrl;
    if (isPlainObject(srcHero.image) && srcHero.image.src !== undefined) {
      const heroSrcCheck = validateSafeImageUrl(srcHero.image.src);
      if (!heroSrcCheck.valid) {
        throw new BadRequestException(`Invalid hero.image.src: ${heroSrcCheck.error}`);
      }
      if (resolvedSrc === undefined) {
        resolvedSrc = heroSrcCheck.value;
      }
      if (heroSrcCheck.value === "" && coverImageUrl === undefined) {
        clearImage = true;
      }
    }

    if (resolvedSrc !== undefined || isPlainObject(srcHero.image)) {
      nextHero.image = {
        src: resolvedSrc !== undefined ? resolvedSrc : "",
        alt: isPlainObject(srcHero.image) && srcHero.image.alt !== undefined
          ? String(srcHero.image.alt || "").trim().slice(0, 300)
          : String(fallbackTitle || "").trim().slice(0, 300),
        ...(resolvedSrc ? pickCoverCredit(isPlainObject(srcHero.image) ? srcHero.image : imageInput) : {}),
      };
    }

    if (nextHero.title === undefined && fallbackTitle) {
      nextHero.title = String(fallbackTitle).trim().slice(0, 300);
    }

    heroObj = nextHero;
  }

  return {
    hasUpdates: true,
    clearImage,
    mediaObjectId,
    coverImageUrl,
    heroObj,
    background: heroObj?.background,
  };
}

/**
 * Sanitizes a URL for HTML `<a href>` or `<img src>` attributes.
 * Returns `""` if unsafe or malformed.
 * @param {unknown} rawUrl
 * @param {{ allowHashAnchor?: boolean }} [options]
 * @returns {string}
 */
function sanitizeSafeHtmlUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return "";
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return "";

  const normalizedProbe = trimmed.replace(/\s+/g, "").toLowerCase();
  for (const blocked of BLOCKED_URL_PROTOCOLS) {
    if (normalizedProbe.startsWith(blocked)) {
      return "";
    }
  }

  if (options.allowHashAnchor && trimmed.startsWith("#")) {
    return SAFE_HASH_ANCHOR_REGEX.test(trimmed) ? trimmed : "";
  }

  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    return "";
  }

  const check = validateSafeHttpOrRelativeUrl(trimmed, { allowEmpty: false });
  return check.valid ? check.value : "";
}

const COMMON_HTML_GLOBAL_ATTRS = [
  "id",
  "class",
  "title",
  "dir",
  "lang",
  "role",
  "aria-label",
  "aria-hidden",
];

const ARTICLE_HTML_SANITIZE_OPTIONS = {
  allowedTags: [
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "br",
    "hr",
    "div",
    "span",
    "figure",
    "figcaption",
    "details",
    "summary",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "del",
    "mark",
    "sub",
    "sup",
    "small",
    "kbd",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "a",
    "img",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "caption",
    "colgroup",
    "col",
  ],
  disallowedTagsMode: "discard",
  allowedAttributes: {
    "*": COMMON_HTML_GLOBAL_ATTRS,
    h1: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    h2: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    h3: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    h4: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    h5: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    h6: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    p: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    span: [...COMMON_HTML_GLOBAL_ATTRS, "style"],
    a: [...COMMON_HTML_GLOBAL_ATTRS, "href", "target", "rel"],
    img: [
      ...COMMON_HTML_GLOBAL_ATTRS,
      "src",
      "alt",
      "width",
      "height",
      "loading",
      "decoding",
      "data-media-id",
      "data-attribution-url",
      "data-provider",
      "data-caption",
      "data-size",
      "data-unsafe-remove",
    ],
    ol: [...COMMON_HTML_GLOBAL_ATTRS, "start", "type", "reversed"],
    code: [...COMMON_HTML_GLOBAL_ATTRS, "data-language"],
    pre: [...COMMON_HTML_GLOBAL_ATTRS, "data-language"],
    th: [...COMMON_HTML_GLOBAL_ATTRS, "colspan", "rowspan", "scope", "align"],
    td: [...COMMON_HTML_GLOBAL_ATTRS, "colspan", "rowspan", "scope", "align"],
    col: [...COMMON_HTML_GLOBAL_ATTRS, "span", "width"],
    colgroup: [...COMMON_HTML_GLOBAL_ATTRS, "span", "width"],
    details: [...COMMON_HTML_GLOBAL_ATTRS, "open"],
    div: [
      ...COMMON_HTML_GLOBAL_ATTRS,
      "style",
      "data-type",
      "data-id",
      "data-heading",
      "data-search-query",
      "data-image-prompt",
      "data-alt",
      "data-position",
      "data-visual-type",
      "data-confidence",
      "data-reason",
      "data-recommended-action",
      "data-product-id",
      "data-contextual-label",
      "data-layout",
      "data-embed-id",
    ],
  },
  allowedStyles: {
    "*": {
      color: [SAFE_COLOR_REGEX],
      "text-align": [SAFE_TEXT_ALIGN_REGEX],
    },
  },
  allowedSchemes: ["http", "https"],
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  enforceHtmlBoundary: true,
  transformTags: {
    a: (_tagName, attribs) => {
      const nextAttribs = { ...attribs };
      const safeHref = sanitizeSafeHtmlUrl(attribs.href, { allowHashAnchor: true });
      if (safeHref) {
        nextAttribs.href = safeHref;
      } else {
        delete nextAttribs.href;
      }
      if (nextAttribs.target && nextAttribs.target !== "_blank" && nextAttribs.target !== "_self") {
        delete nextAttribs.target;
      }
      if (nextAttribs.target === "_blank" || (safeHref && /^https?:\/\//i.test(safeHref))) {
        nextAttribs.rel = "noopener noreferrer";
      }
      return { tagName: "a", attribs: nextAttribs };
    },
    img: (_tagName, attribs) => {
      const nextAttribs = { ...attribs };
      delete nextAttribs["data-unsafe-remove"];
      const safeSrc = sanitizeSafeHtmlUrl(attribs.src, { allowHashAnchor: false });
      if (!safeSrc) {
        return { tagName: "img", attribs: { "data-unsafe-remove": "1" } };
      }
      nextAttribs.src = safeSrc;
      if (attribs["data-attribution-url"] !== undefined) {
        const safeAttribution = sanitizeSafeHtmlUrl(attribs["data-attribution-url"], {
          allowHashAnchor: false,
        });
        if (safeAttribution) {
          nextAttribs["data-attribution-url"] = safeAttribution;
        } else {
          delete nextAttribs["data-attribution-url"];
        }
      }
      // Same sizes as open-idear/src/lib/security/sanitizeHtml.ts
      if (!["small", "medium"].includes(attribs["data-size"])) {
        delete nextAttribs["data-size"];
      }
      return { tagName: "img", attribs: nextAttribs };
    },
    div: (_tagName, attribs) => {
      const nextAttribs = { ...attribs };
      const dataType = nextAttribs["data-type"];
      if (!dataType || !ALLOWED_TIPTAP_NODE_TYPES.has(dataType)) {
        for (const key of Object.keys(nextAttribs)) {
          if (key.startsWith("data-")) {
            delete nextAttribs[key];
          }
        }
      }
      return { tagName: "div", attribs: nextAttribs };
    },
  },
  exclusiveFilter: (frame) => frame.tag === "img" && frame.attribs["data-unsafe-remove"] === "1",
};

/**
 * Defense-in-depth AST HTML sanitizer for stored article / version HTML (S2-INT-01).
 * @param {unknown} dirtyHtml
 * @returns {string}
 */
function sanitizeArticleHtml(dirtyHtml) {
  if (typeof dirtyHtml !== "string" || !dirtyHtml.trim()) {
    return "";
  }
  return sanitizeHtmlLib(dirtyHtml, ARTICLE_HTML_SANITIZE_OPTIONS);
}

/**
 * Sanitizes `content` when it contains HTML markup while leaving plain text / pure Markdown strings intact.
 * Any HTML/XML tag candidate (`<tag`, `</tag`, `<!`) triggers full AST sanitization.
 * @param {unknown} content
 * @returns {string}
 */
function sanitizeRichContentIfHtml(content) {
  if (typeof content !== "string") return "";
  if (!content.trim()) return content;
  if (isRichHtmlContent(content) || /<[a-zA-Z!/]/.test(content)) {
    return sanitizeArticleHtml(content);
  }
  return content;
}

/**
 * Projects a populated author/user object to strictly public profile fields (no email, role, or credentials).
 * Preserves unpopulated ObjectId/string references untouched.
 * @param {unknown} author
 * @returns {any}
 */
function sanitizePublicAuthor(author) {
  if (!author || typeof author !== "object") return author;
  if (typeof author.toHexString === "function" || author._bsontype === "ObjectId" || author._bsontype === "ObjectID") {
    return author;
  }
  const plain = typeof author.toObject === "function" ? author.toObject() : author;
  if (!isPlainObject(plain) && typeof plain !== "object") return author;

  const safeAuthor = {};
  if (plain._id !== undefined) safeAuthor._id = plain._id;
  if (plain.id !== undefined) safeAuthor.id = plain.id;
  if (plain.username !== undefined) safeAuthor.username = plain.username;
  if (plain.name !== undefined) safeAuthor.name = plain.name;
  if (plain.avatar !== undefined) safeAuthor.avatar = plain.avatar;
  if (plain.avatarUrl !== undefined) safeAuthor.avatarUrl = plain.avatarUrl;
  return safeAuthor;
}

/**
 * Centralized public serializer for Post / Article payloads (S2-INT-02).
 * Strips `aiContext`, `translation.aiContext`, `del_flag`, `__v`, and private author fields (`email`, `role`, credentials).
 * @param {Record<string, any> | null} postObj
 * @returns {Record<string, any> | null}
 */
function serializePublicPost(postObj) {
  if (!postObj || typeof postObj !== "object") return postObj;

  const base = typeof postObj.toObject === "function" ? postObj.toObject() : postObj;
  const clone = { ...base };
  delete clone.aiContext;
  delete clone.del_flag;
  delete clone.__v;

  if (clone.author && typeof clone.author === "object") {
    clone.author = sanitizePublicAuthor(clone.author);
  }
  if (clone.user && typeof clone.user === "object") {
    clone.user = sanitizePublicAuthor(clone.user);
  }
  if (clone.createdBy && typeof clone.createdBy === "object") {
    clone.createdBy = sanitizePublicAuthor(clone.createdBy);
  }

  if (clone.translation && typeof clone.translation === "object") {
    const transClone = { ...clone.translation };
    delete transClone.aiContext;
    delete transClone.__v;
    clone.translation = transClone;
  }

  return clone;
}

/**
 * Applies `serializePublicPost` across an array of post objects.
 * @param {any[]} posts
 * @returns {any[]}
 */
function serializePublicPostList(posts) {
  if (!Array.isArray(posts)) return [];
  return posts.map((p) => serializePublicPost(p));
}

/**
 * Backward-compatible alias for `serializePublicPost`.
 * @param {Record<string, any> | null} postObj
 * @returns {Record<string, any> | null}
 */
function stripPrivatePostFields(postObj) {
  return serializePublicPost(postObj);
}

module.exports = {
  PUBLIC_AUTHOR_SELECT,
  isPlainObject,
  isRichHtmlContent,
  stripHtmlToPlainText,
  calculateReadTime,
  validateSafeHttpOrRelativeUrl,
  validateSafeImageUrl,
  validateSafeCanonicalUrl,
  sanitizeArticleHtml,
  sanitizeRichContentIfHtml,
  sanitizeAiContext,
  normalizeSeoMetadata,
  normalizeHeroMetadata,
  pickCoverCredit,
  coverFromHero,
  sanitizePublicAuthor,
  serializePublicPost,
  serializePublicPostList,
  stripPrivatePostFields,
};
