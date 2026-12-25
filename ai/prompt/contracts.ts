// =============================================================================
//  PROMPT CONTRACTS — ZOD VARIABLE & FRONTMATTER METADATA VALIDATION
//  ai/prompt/contracts.ts
// =============================================================================

import { z, type ZodSchema } from "zod";
import type { PromptDefinition } from "./loader";

export const PROMPT_TEMPERATURE_MIN = 0;
export const PROMPT_TEMPERATURE_MAX = 2.0;
export const PROMPT_MAX_TOKENS_MIN = 1;
export const PROMPT_MAX_TOKENS_MAX = 16384;

/**
 * Security-sensitive keys that prompt frontmatter metadata must NEVER override.
 */
export const FORBIDDEN_FRONTMATTER_OVERRIDE_KEYS = new Set<string>([
  "model",
  "provider",
  "allowedModels",
  "timeoutMs",
  "budgetCap",
  "maxAttempts",
  "userId",
  "scope",
  "apiKey",
  "baseUrl",
  "credentials",
]);

export const SUPPORTED_FRONTMATTER_METADATA_KEYS = new Set<string>([
  "temperature",
  "maxTokens",
  "constraints",
]);

export class PromptVariableError extends Error {
  readonly status = 400;
  readonly code = "PROMPT_VARIABLE_ERROR";
  readonly missingVariables: string[];
  readonly invalidVariables: string[];

  constructor(
    message: string,
    missingVariables: string[] = [],
    invalidVariables: string[] = []
  ) {
    super(message);
    this.name = "PromptVariableError";
    this.missingVariables = missingVariables;
    this.invalidVariables = invalidVariables;
  }
}

export class PromptMetadataError extends Error {
  readonly status = 400;
  readonly code = "PROMPT_METADATA_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "PromptMetadataError";
  }
}

export interface ValidatedPromptMetadata {
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly constraints?: string | string[];
}

export interface PromptVariableContract {
  readonly required: string[];
  readonly optionalDefaults?: Record<string, string>;
  readonly allowEmptyRequired?: string[];
  readonly schema?: ZodSchema<any>;
}

const VALID_PLACEHOLDER_REGEX = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

/**
 * Extracts all unique template placeholder names `{varName}` from a template string.
 */
export function extractTemplateVariables(template?: string): string[] {
  if (!template) return [];
  const found = new Set<string>();
  const regex = new RegExp(VALID_PLACEHOLDER_REGEX.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(template)) !== null) {
    if (match[1]) {
      found.add(match[1]);
    }
  }
  return Array.from(found);
}

/**
 * Validates prompt frontmatter metadata (temperature, maxTokens, constraints).
 * Rejects invalid numeric ranges or malformed types; strips forbidden security-sensitive overrides.
 */
export function validatePromptMetadata(
  promptName: string,
  rawMetadata?: Record<string, any>
): ValidatedPromptMetadata {
  if (!rawMetadata || typeof rawMetadata !== "object" || Array.isArray(rawMetadata)) {
    return {};
  }

  for (const key of Object.keys(rawMetadata)) {
    if (FORBIDDEN_FRONTMATTER_OVERRIDE_KEYS.has(key)) {
      console.warn(
        `[PromptGovernance] Ignored forbidden security-sensitive frontmatter metadata key "${key}" in prompt "${promptName}".`
      );
    } else if (!SUPPORTED_FRONTMATTER_METADATA_KEYS.has(key)) {
      console.warn(
        `[PromptGovernance] Ignored unsupported frontmatter metadata key "${key}" in prompt "${promptName}".`
      );
    }
  }

  let temperature: number | undefined;
  if (rawMetadata.temperature !== undefined) {
    if (
      typeof rawMetadata.temperature !== "number" ||
      !Number.isFinite(rawMetadata.temperature)
    ) {
      throw new PromptMetadataError(
        `Invalid frontmatter temperature for prompt "${promptName}": must be a finite number.`
      );
    }
    if (
      rawMetadata.temperature < PROMPT_TEMPERATURE_MIN ||
      rawMetadata.temperature > PROMPT_TEMPERATURE_MAX
    ) {
      throw new PromptMetadataError(
        `Invalid frontmatter temperature ${rawMetadata.temperature} for prompt "${promptName}": must be between ${PROMPT_TEMPERATURE_MIN} and ${PROMPT_TEMPERATURE_MAX}.`
      );
    }
    temperature = rawMetadata.temperature;
  }

  let maxTokens: number | undefined;
  if (rawMetadata.maxTokens !== undefined) {
    if (
      typeof rawMetadata.maxTokens !== "number" ||
      !Number.isFinite(rawMetadata.maxTokens) ||
      !Number.isInteger(rawMetadata.maxTokens)
    ) {
      throw new PromptMetadataError(
        `Invalid frontmatter maxTokens for prompt "${promptName}": must be a positive integer.`
      );
    }
    if (
      rawMetadata.maxTokens < PROMPT_MAX_TOKENS_MIN ||
      rawMetadata.maxTokens > PROMPT_MAX_TOKENS_MAX
    ) {
      throw new PromptMetadataError(
        `Invalid frontmatter maxTokens ${rawMetadata.maxTokens} for prompt "${promptName}": must be between ${PROMPT_MAX_TOKENS_MIN} and ${PROMPT_MAX_TOKENS_MAX}.`
      );
    }
    maxTokens = rawMetadata.maxTokens;
  }

  let constraints: string | string[] | undefined;
  if (rawMetadata.constraints !== undefined) {
    if (typeof rawMetadata.constraints === "string") {
      constraints = rawMetadata.constraints;
    } else if (
      Array.isArray(rawMetadata.constraints) &&
      rawMetadata.constraints.every((c) => typeof c === "string")
    ) {
      constraints = rawMetadata.constraints;
    } else {
      throw new PromptMetadataError(
        `Invalid frontmatter constraints for prompt "${promptName}": must be a string or string array.`
      );
    }
  }

  return {
    ...(temperature !== undefined && { temperature }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(constraints !== undefined && { constraints }),
  };
}

const NonEmptyPromptValueSchema = z.union([
  z.string().refine((s) => s.trim().length > 0, "Must not be empty"),
  z.number().refine((n) => Number.isFinite(n), "Must be finite number"),
  z.boolean(),
  z.record(z.string(), z.any()).refine((o) => Object.keys(o).length > 0, "Must not be empty object"),
  z.array(z.any()).refine((a) => a.length > 0, "Must not be empty array"),
]);

export const DEFAULT_PROMPT_VARIABLE_CONTRACTS: Record<string, PromptVariableContract> = {
  planner: {
    required: ["topic", "audience", "goal", "tone", "length", "category"],
    schema: z.object({
      topic: NonEmptyPromptValueSchema,
    }).passthrough(),
  },
  "planner:v2": {
    required: ["topic"],
  },
  writer: {
    required: ["plan"],
    optionalDefaults: { additionalInstructions: "" },
    schema: z.object({
      plan: NonEmptyPromptValueSchema,
    }).passthrough(),
  },
  translator: {
    required: ["sourceLocale", "targetLocale", "sourceTitle", "sourceContent"],
    optionalDefaults: { sourceDescription: "", additionalInstructions: "" },
  },
  continue: {
    required: ["surroundingContext"],
    optionalDefaults: { additionalInstructions: "" },
  },
  improve: {
    required: ["selectedText"],
    optionalDefaults: {
      instruction: "Improve clarity, grammar, and readability while preserving original meaning.",
      surroundingContext: "",
      audience: "general",
      tone: "informative",
    },
  },
  example: {
    required: ["selectedText"],
    optionalDefaults: {
      additionalInstructions: "",
      surroundingContext: "",
      language: "en",
      articleTitle: "",
      audience: "developers",
      sectionTitle: "",
    },
  },
  review: {
    required: ["title", "content"],
  },
  "content-studio-ideas": {
    required: ["topic", "contentGoal", "numberOfIdeas"],
    optionalDefaults: {
      existingCategories: "General",
      existingInventoryContext: "None (new topic area)",
      contentIntelligenceContext: "None",
    },
  },
  "content-studio-brief": {
    required: [
      "title",
      "hook",
      "contentType",
      "category",
      "targetAudience",
      "difficulty",
      "searchIntent",
      "keywords",
    ],
    optionalDefaults: {
      existingCategories: "None provided",
      authorInput: "None",
    },
  },
  "content-studio-editor": {
    required: ["article", "title", "language", "authorInput", "fixedOpening"],
    optionalDefaults: { writingStyle: "" },
  },
  "content-studio-outline": {
    required: [
      "ideaTitle",
      "ideaHook",
      "contentType",
      "searchIntent",
      "category",
      "targetAudience",
      "tone",
      "length",
      "objective",
    ],
    optionalDefaults: {
      format: "Explainer",
      angle: "Not specified",
      authorInput: "None",
      writingStyle: "None",
    },
  },
  diagram: {
    required: ["diagramTypeInstructions", "editorContent"],
    optionalDefaults: {
      additionalInstructions: "",
    },
  },
  "smart-publish-description": {
    required: ["title", "content"],
  },
  "smart-publish-tags": {
    required: ["title", "content"],
    optionalDefaults: {
      existingTagsSection: "",
    },
  },
  "smart-publish-category": {
    required: ["title", "content", "categoryList"],
  },
  "internal-link": {
    required: ["candidatePostsJson", "blocksJson"],
  },
  "publisher-planner": {
    required: ["topic"],
    optionalDefaults: { audience: "developers" },
  },
  "publisher-writer": {
    required: ["plan"],
    optionalDefaults: { additionalInstructions: "" },
  },
  "publisher-seo": {
    required: ["title"],
    optionalDefaults: { keywords: "" },
  },
  "publisher-image": {
    required: ["title"],
    optionalDefaults: { keywords: "" },
  },
  seo: { required: ["title", "content"] },
  metadata: { required: ["title", "content"] },
  affiliate: { required: ["content"] },
  category: { required: ["content"] },
  "comparison-table": { required: ["content"] },
  "content-gap": { required: ["content"] },
  faq: { required: ["content"] },
  "internal-links": { required: ["content"] },
  "social-post": { required: ["content"] },
  suggest: { required: ["content"] },
  image: { required: [] },
  research: {
    required: ["topic", "sourcesJson"],
    optionalDefaults: {
      audience: "General technical readers",
      language: "English",
    },
  },
  "fact-check": {
    required: ["articleContent", "evidenceJson"],
    optionalDefaults: {
      articleTitle: "Untitled Article",
      language: "English",
      maxClaims: "20",
    },
  },
};

/**
 * Safely serializes an arbitrary validated value to string without producing
 * "[object Object]", "undefined", or "null".
 */
export function serializePromptVariable(
  key: string,
  value: unknown
): string {
  if (value === undefined || value === null) {
    throw new PromptVariableError(
      `Prompt variable "${key}" cannot be null or undefined.`,
      [key],
      [key]
    );
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new PromptVariableError(
        `Prompt variable "${key}" must be a finite number.`,
        [],
        [key]
      );
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new PromptVariableError(
      `Prompt variable "${key}" has unsupported type "${typeof value}".`,
      [],
      [key]
    );
  }
  if (Array.isArray(value)) {
    // String arrays (e.g. keywords, targetAudience) serialize cleanly; nested objects serialize as JSON
    const allPrimitives = value.every(
      (item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean"
    );
    return allPrimitives ? value.join(", ") : JSON.stringify(value, null, 2);
  }
  if (typeof value === "object") {
    try {
      const json = JSON.stringify(value, null, 2);
      if (json === undefined) {
        throw new Error("Non-JSON object");
      }
      return json;
    } catch {
      throw new PromptVariableError(
        `Prompt variable "${key}" is not JSON-serializable.`,
        [],
        [key]
      );
    }
  }
  throw new PromptVariableError(
    `Prompt variable "${key}" has unsupported value.`,
    [],
    [key]
  );
}

/**
 * Validates and normalizes variables for a loaded PromptDefinition using either
 * its registered contract or the placeholders discovered in the template.
 */
export function validateAndNormalizePromptVariables(
  promptDef: PromptDefinition,
  rawInput: Record<string, any> = {},
  customContracts: Record<string, PromptVariableContract> = {}
): Record<string, string> {
  if (rawInput !== undefined && (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput))) {
    throw new PromptVariableError("Prompt input must be a plain object.", [], ["input"]);
  }

  const versionedKey = `${promptDef.name}:${promptDef.version}`;
  const contract =
    customContracts[versionedKey] ||
    customContracts[promptDef.name] ||
    DEFAULT_PROMPT_VARIABLE_CONTRACTS[versionedKey] ||
    DEFAULT_PROMPT_VARIABLE_CONTRACTS[promptDef.name];

  const discoveredVars = new Set<string>([
    ...extractTemplateVariables(promptDef.system),
    ...extractTemplateVariables(promptDef.user),
  ]);

  const optionalDefaults = contract?.optionalDefaults || {};
  const requiredVars = new Set<string>();

  if (contract) {
    for (const req of contract.required) {
      // Only enforce contract keys that exist on this version or when version matches default
      if (discoveredVars.size === 0 || discoveredVars.has(req)) {
        requiredVars.add(req);
      }
    }
  }
  for (const v of discoveredVars) {
    if (!(v in optionalDefaults)) {
      requiredVars.add(v);
    }
  }

  const missingVariables: string[] = [];
  const invalidVariables: string[] = [];
  const normalized: Record<string, string> = {};

  // Validate required variables
  for (const key of requiredVars) {
    const val = rawInput[key];
    if (val === undefined || val === null) {
      missingVariables.push(key);
      continue;
    }
    if (typeof val === "string" && val.trim().length === 0) {
      missingVariables.push(key);
      continue;
    }
    try {
      normalized[key] = serializePromptVariable(key, val);
    } catch {
      invalidVariables.push(key);
    }
  }

  if (missingVariables.length > 0 || invalidVariables.length > 0) {
    const parts: string[] = [];
    if (missingVariables.length > 0) {
      parts.push(`missing required variable(s): ${missingVariables.join(", ")}`);
    }
    if (invalidVariables.length > 0) {
      parts.push(`invalid variable value(s): ${invalidVariables.join(", ")}`);
    }
    throw new PromptVariableError(
      `Prompt "${promptDef.name}" (${promptDef.version}) validation failed: ${parts.join("; ")}.`,
      missingVariables,
      invalidVariables
    );
  }

  // Apply documented defaults for optional variables
  for (const [optKey, defaultVal] of Object.entries(optionalDefaults)) {
    const rawVal = rawInput[optKey];
    if (rawVal === undefined || rawVal === null) {
      normalized[optKey] = defaultVal;
    } else {
      normalized[optKey] = serializePromptVariable(optKey, rawVal);
    }
  }

  // Preserve extra input keys safely serialized if non-null/defined
  for (const [key, val] of Object.entries(rawInput)) {
    if (key in normalized) continue;
    if (val === undefined || val === null) continue;
    if (typeof val === "function" || typeof val === "symbol") continue;
    try {
      normalized[key] = serializePromptVariable(key, val);
    } catch {
      // Ignore unserializable auxiliary internal fields not referenced in template
    }
  }

  if (contract?.schema) {
    const parsed = contract.schema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path?.join(".") || "input";
      throw new PromptVariableError(
        `Prompt "${promptDef.name}" schema validation failed on "${field}": ${issue?.message || "invalid value"}.`,
        [],
        [field]
      );
    }
  }

  return normalized;
}
