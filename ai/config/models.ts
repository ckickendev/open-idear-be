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
  quality: "gemini-3.5-flash",
  /** Long-form editorial writing: uses Claude Sonnet when AI_WRITER_PROVIDER=anthropic + ANTHROPIC_API_KEY are set, else Gemini Pro */
  writer: "gemini-2.5-pro",
  /** Multimodal: analyzeImage.step, OCR, vision tasks */
  vision: "gemini-3.5-flash",
  /** Default fallback when no alias is specified */
  default: "gemini-3.5-flash-lite",
} as const;

export const MODEL_FALLBACK_CHAIN: Readonly<Record<string, readonly string[]>> = {
  "gemini-3.5-flash-lite": ["gemini-3-flash-preview", "gemini-3.5-flash", "gemini-2.5-flash"],
  "gemini-3.5-flash": ["gemini-3-flash-preview", "gemini-2.5-flash", "gemini-3.5-flash-lite"],
  "gemini-2.5-pro": ["gemini-3.5-flash", "gemini-2.5-flash", "gemini-3-flash-preview"],
  "claude-sonnet-4-5-20250929": ["gemini-2.5-pro", "gemini-3.5-flash"],
  "gemini-3-flash-preview": ["gemini-3.5-flash", "gemini-2.5-flash", "gemini-3.5-flash-lite"],
  "gemini-2.5-flash": ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-3.5-flash-lite"],
} as const;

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
    return process.env.GEMINI_WRITER_MODEL?.trim() || MODEL_ALIASES.writer;
  }
  if (alias in MODEL_ALIASES) {
    return (MODEL_ALIASES as any)[alias];
  }
  return alias;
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
    id: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    shortLabel: "Gemini 2.5 Pro",
    provider: "gemini",
    badge: "Deep Reasoning",
    description: "Strong technical depth, long research context, and structured hardware/code analysis.",
    speed: "deep",
  },
  {
    id: "gemini-3.5-flash",
    label: "Gemini 3.5 Flash",
    shortLabel: "Gemini 3.5 Flash",
    provider: "gemini",
    badge: "Balanced",
    description: "Fast turnaround with solid structure for everyday drafts and quick iterations.",
    speed: "fast",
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
  const trimmed = rawModel.trim();
  if (!trimmed) return { valid: true };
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
    "gemini-3.5-flash",
  ];
  return [primary, ...fallbacks.filter((m) => m !== primary)];
}
