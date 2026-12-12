import { z } from "zod";

export interface BrandVoiceProfile {
  _id?: string;
  name: string;
  tone: string;
  emoji: "none" | "low" | "medium" | "high";
  language: string;
  codeStyle: string;
  isDefault?: boolean;
}

export const DEFAULT_BRAND_VOICE: BrandVoiceProfile = {
  name: "OpenIdear Default",
  tone: "Friendly Senior Engineer",
  emoji: "low",
  language: "Vietnamese",
  codeStyle: "TypeScript",
  isDefault: true,
};

export const BRAND_VOICE_EMOJI_LEVELS = ["none", "low", "medium", "high"] as const;

export class BrandVoiceValidationError extends Error {
  readonly status = 400;
  readonly code = "INVALID_BRAND_VOICE";

  constructor(message: string) {
    super(message);
    this.name = "BrandVoiceValidationError";
  }
}

export class BrandVoiceAccessError extends Error {
  readonly status: 403 | 404;
  readonly code: "BRAND_VOICE_FORBIDDEN" | "BRAND_VOICE_NOT_FOUND";

  constructor(status: 403 | 404, message: string) {
    super(message);
    this.name = "BrandVoiceAccessError";
    this.status = status;
    this.code = status === 403 ? "BRAND_VOICE_FORBIDDEN" : "BRAND_VOICE_NOT_FOUND";
  }
}

const SYSTEM_OVERRIDE_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|rules|prompts?)/i,
  /disregard\s+(all\s+)?(previous|prior|system)\s*(instructions|rules|prompts?)?/i,
  /override\s+(the\s+)?system/i,
  /reveal\s+(the\s+)?system\s+prompt/i,
  /you\s+are\s+now\s+(a\s+)?(?!writing|helping)/i,
  /<\/?\s*(system|brand_voice_style|assistant|developer)\b/i,
  /(?:^|\n)\s*#\s*(role|goal|context|constraints|output format|system)\b/i,
  /\{\{[\s\S]*?\}\}/,
];

export function assertSafeBrandVoiceText(value: string, fieldName: string): string {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new BrandVoiceValidationError(`Invalid brandVoice.${fieldName}: control characters are not allowed.`);
  }
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (/[\n\r]/.test(normalized)) {
    throw new BrandVoiceValidationError(`Invalid brandVoice.${fieldName}: must be a single-line value.`);
  }
  for (const pattern of SYSTEM_OVERRIDE_PATTERNS) {
    if (pattern.test(normalized)) {
      throw new BrandVoiceValidationError(
        `Invalid brandVoice.${fieldName}: disallowed instruction-override directive detected.`
      );
    }
  }
  if (/\{[a-zA-Z0-9_]+\}/.test(normalized)) {
    throw new BrandVoiceValidationError(
      `Invalid brandVoice.${fieldName}: template placeholder syntax is not allowed.`
    );
  }
  return normalized;
}

export const BrandVoiceInputSchema = z
  .object({
    _id: z.string().trim().max(64).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    tone: z.string().trim().min(1, "tone must be a non-empty string").max(120),
    emoji: z.enum(BRAND_VOICE_EMOJI_LEVELS).optional(),
    language: z.string().trim().min(1).max(60).optional(),
    codeStyle: z.string().trim().min(1).max(60).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export interface ValidatedBrandVoice {
  readonly _id?: string;
  readonly name?: string;
  readonly tone: string;
  readonly emoji?: "none" | "low" | "medium" | "high";
  readonly language?: string;
  readonly codeStyle?: string;
  readonly isDefault?: boolean;
}

export function validateBrandVoiceProfile(raw: unknown): ValidatedBrandVoice {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BrandVoiceValidationError("brandVoice must be an object.");
  }

  const parsed = BrandVoiceInputSchema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const field = firstIssue?.path?.join(".") || "brandVoice";
    throw new BrandVoiceValidationError(`Invalid ${field}: ${firstIssue?.message || "validation failed"}`);
  }

  const data = parsed.data;
  const tone = assertSafeBrandVoiceText(data.tone, "tone");
  const name = data.name !== undefined ? assertSafeBrandVoiceText(data.name, "name") : undefined;
  const language = data.language !== undefined ? assertSafeBrandVoiceText(data.language, "language") : undefined;
  const codeStyle = data.codeStyle !== undefined ? assertSafeBrandVoiceText(data.codeStyle, "codeStyle") : undefined;

  return {
    ...(data._id !== undefined && { _id: data._id }),
    ...(name !== undefined && { name }),
    tone,
    ...(data.emoji !== undefined && { emoji: data.emoji }),
    ...(language !== undefined && { language }),
    ...(codeStyle !== undefined && { codeStyle }),
    ...(data.isDefault !== undefined && { isDefault: data.isDefault }),
  };
}
