/**
 * ai/config/models.ts
 *
 * Centralized model alias registry.
 * Maps semantic capability names to actual Gemini model identifiers.
 *
 * Update only this map when Google releases new model versions.
 * All agents, workflows, and the GeminiProvider import aliases from here.
 */

export const MODEL_ALIASES = {
  /** High-throughput, low-latency: classification, tags, quick utility steps */
  fast: "gemini-3.5-flash-lite",
  /** High-quality reasoning: SEO scoring, quality review, outlining */
  quality: "gemini-helium",
  /** Long-form editorial writing: uses Claude Sonnet when AI_WRITER_PROVIDER=anthropic + ANTHROPIC_API_KEY are set, else Gemini Helium */
  writer: "gemini-helium",
  /** Multimodal: analyzeImage.step, OCR, vision tasks */
  vision: "gemini-helium",
  /** Default fallback when no alias is specified */
  default: "gemini-3.5-flash-lite",
} as const;

/**
 * Models Google has shut down, mapped to the model that replaces them here.
 * Keeps saved user choices, queued jobs and env overrides working.
 */
export const RETIRED_MODELS: Readonly<Record<string, string>> = {
  "gemini-2.5-pro": "gemini-helium",
  "gemini-3.5-flash": "gemini-helium",
  "gemini-2.5-flash": "gemini-3.5-flash-lite",
  "gemini-2.0-flash": "gemini-3.5-flash-lite",
  "gemini-1.5-pro": "gemini-helium",
  "gemini-1.5-flash": "gemini-3.5-flash-lite",
};

export const MODEL_FALLBACK_CHAIN: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-carbon": ["gemini-helium", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
  // Flash Lite first: Helium and 3.8 Flash tend to be overloaded together, and most calls try one fallback
  "gemini-helium": ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
  "gemini-3.8-flash": ["gemini-helium", "gemini-3.5-flash-lite"],
  "gemini-3.5-flash-lite": ["gemini-3-flash-preview", "gemini-helium"],
  "gemini-3-flash-preview": ["gemini-3.5-flash-lite", "gemini-helium"],
  "claude-sonnet-4-5-20250929": ["gemini-helium", "gemini-3.8-flash"],
} as const;

export type ThinkingLevel = "low" | "medium" | "high";

interface ModelProfile {
  /** Accepts thinkingLevel. These models think before answering, inside maxOutputTokens */
  readonly thinking?: boolean;
  /** Multiplies the caller's timeout, for models that take longer to answer */
  readonly timeoutFactor?: number;
  /** Has no free tier, so a quota error usually means billing is off */
  readonly paidOnly?: boolean;
}

const MODEL_PROFILES: Readonly<Record<string, ModelProfile>> = {
  // 2x keeps editor requests under Cloudflare's 100s limit and one article attempt inside the 5 min job lease
  "gemini-4-carbon": { thinking: true, timeoutFactor: 2, paidOnly: true },
  "gemini-helium": { thinking: true, timeoutFactor: 1.5 },
  "gemini-3.8-flash": { thinking: true, timeoutFactor: 1.5 },
};

export function getModelProfile(modelOrAlias?: string): ModelProfile {
  return MODEL_PROFILES[resolveModel(modelOrAlias)] || {};
}

/** Scales a base timeout to the model that will run. */
export function getModelTimeoutMs(modelOrAlias: string | undefined, baseMs: number): number {
  return Math.round(baseMs * (getModelProfile(modelOrAlias).timeoutFactor ?? 1));
}

/**
 * Resolves a semantic alias (e.g., "fast", "writer") to an actual model ID.
 * Supports opting into Claude Sonnet for the "writer" tier via:
 *   AI_WRITER_PROVIDER=anthropic
 *   ANTHROPIC_API_KEY=sk-ant-...
 *   ANTHROPIC_WRITER_MODEL=claude-sonnet-4-5-20250929 (optional)
 */
export function resolveModel(alias?: string): string {
  if (!alias) return MODEL_ALIASES.default;
  if (alias === "writer") {
    const preferAnthropic =
      String(process.env.AI_WRITER_PROVIDER || "").trim().toLowerCase() === "anthropic" &&
      Boolean(String(process.env.ANTHROPIC_API_KEY || "").trim());
    if (preferAnthropic) {
      return process.env.ANTHROPIC_WRITER_MODEL?.trim() || "claude-sonnet-4-5-20250929";
    }
    const writer = process.env.GEMINI_WRITER_MODEL?.trim() || MODEL_ALIASES.writer;
    return RETIRED_MODELS[writer] || writer;
  }
  if (alias in MODEL_ALIASES) {
    return (MODEL_ALIASES as any)[alias];
  }
  return RETIRED_MODELS[alias] || alias;
}

/**
 * Infers the preferred provider ID ("anthropic" vs "gemini") from a resolved model ID.
 */
export function resolveProviderIdForModel(modelId?: string): string | undefined {
  if (!modelId) return undefined;
  if (modelId.toLowerCase().startsWith("claude")) return "anthropic";
  if (modelId.toLowerCase().startsWith("gemini")) return "gemini";
  return undefined;
}

// =============================================================================
//  SELECTABLE CONTENT MODEL CATALOG (Frontend Bottom Model Selector)
// =============================================================================

export interface SelectableContentModel {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly provider: "anthropic" | "gemini";
  readonly badge: string;
  readonly description: string;
  readonly speed: "fast" | "balanced" | "deep";
}

export const SELECTABLE_CONTENT_MODELS: readonly SelectableContentModel[] = [
  {
    id: "claude-sonnet-4-5-20250929",
    label: "Claude Sonnet 4.5",
    shortLabel: "Claude Sonnet",
    provider: "anthropic",
    badge: "Best Human Voice",
    description: "Warmest, punchiest editorial prose with natural rhythm and strong opinions.",
    speed: "balanced",
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini Carbon",
    shortLabel: "Gemini Carbon",
    provider: "gemini",
    badge: "Strongest",
    description: "Deepest reasoning for long, technical or research-heavy articles. Slower, and needs a paid API key.",
    speed: "deep",
  },
  {
    id: "gemini-helium",
    label: "Gemini Helium",
    shortLabel: "Gemini Helium",
    provider: "gemini",
    badge: "Best Balance",
    description: "Strong writing at good speed for everyday articles, rewrites and edits.",
    speed: "balanced",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash Lite",
    shortLabel: "Flash Lite",
    provider: "gemini",
    badge: "Ultra Fast",
    description: "Lightweight model for rapid outlines, rough drafts, and low-latency edits.",
    speed: "fast",
  },
] as const;

const ALLOWED_SELECTABLE_MODEL_IDS = new Set<string>(
  SELECTABLE_CONTENT_MODELS.map((m) => m.id)
);

/**
 * Validates a client-supplied model override against the server allowlist.
 * Returns `{ valid: true, modelId: undefined }` when omitted.
 */
export function validateSelectableModelId(rawModel: unknown): {
  valid: boolean;
  modelId?: string;
  error?: string;
} {
  if (rawModel === undefined || rawModel === null || rawModel === "") {
    return { valid: true };
  }
  if (typeof rawModel !== "string") {
    return { valid: false, error: "model must be a string" };
  }
  const requested = rawModel.trim();
  if (!requested) return { valid: true };
  const trimmed = RETIRED_MODELS[requested] || requested;
  if (!ALLOWED_SELECTABLE_MODEL_IDS.has(trimmed)) {
    return {
      valid: false,
      error: `Unsupported model "${trimmed}". Allowed: ${Array.from(ALLOWED_SELECTABLE_MODEL_IDS).join(", ")}`,
    };
  }
  return { valid: true, modelId: trimmed };
}

/**
 * Returns the selectable content model catalog enriched with live server-side
 * provider availability (never exposing API keys).
 */
export function getSelectableModelsStatus(
  env: Record<string, string | undefined> = process.env
): {
  defaultModel: string;
  models: Array<SelectableContentModel & { available: boolean; unavailableReason?: string }>;
} {
  const hasGemini = Boolean(
    (env.GEMINI_API_KEY ||
      env.GOOGLE_GENERATIVE_AI_API_KEY ||
      env.GOOGLE_GEMINI_API_KEY ||
      env.GOOGLE_API_KEY ||
      "").trim()
  );
  const hasAnthropic = Boolean((env.ANTHROPIC_API_KEY || "").trim());

  const models = SELECTABLE_CONTENT_MODELS.map((m) => {
    const available = m.provider === "anthropic" ? hasAnthropic : hasGemini;
    return {
      ...m,
      available,
      ...(!available
        ? {
            unavailableReason:
              m.provider === "anthropic"
                ? "Add ANTHROPIC_API_KEY in backend .env"
                : "Add GEMINI_API_KEY in backend .env",
          }
        : {}),
    };
  });

  const resolvedDefault = resolveModel("writer");
  const defaultIsAvailable = models.some((m) => m.id === resolvedDefault && m.available);
  const firstAvailable = models.find((m) => m.available)?.id || resolvedDefault;

  return {
    defaultModel: defaultIsAvailable ? resolvedDefault : firstAvailable,
    models,
  };
}

/**
 * Resolves an ordered list of candidate models for multi-model failover resilience.
 */
export function getModelFallbacks(modelOrAlias?: string): string[] {
  const primary = resolveModel(modelOrAlias);
  const fallbacks = (MODEL_FALLBACK_CHAIN as Record<string, readonly string[]>)[primary] || [
    "gemini-3.5-flash-lite",
    "gemini-helium",
  ];
  return [primary, ...fallbacks.filter((m) => m !== primary)];
}
