// =============================================================================
//  AI CONTENT STUDIO — OUTLINE GENERATOR SERVICE
//  ai/content-studio/outline-generator.ts
//
//  Design Decisions:
//  - Transforms a chosen idea and structured content brief into a deep,
//    logically sequenced ContentOutline with introduction, sections, and FAQ.
//  - Delegates execution to the centralized AI Execution Facade with prompt
//    versioning and zod validation.
//  - Gracefully falls back to providerRegistry when prompt templates are unavailable.
// =============================================================================

import {
  classifyAIError,
  ConcurrencyLimitError,
  executeProviderWithPolicy,
} from "../execution";
import { executePlanning } from "./planning-execution";
import { providerRegistry } from "../provider";
import { promptRegistry, PromptBuilder } from "../prompt";
import { BrandVoiceService, type BrandVoiceProfile } from "../brand-voice";
import {
  OutlineGeneratorInputSchema,
  SectionVisualSchema,
  type ContentOutline,
  type OutlineGeneratorInput,
  formatAngle,
  resolveArticleFormat,
} from "./schemas";
import {
  CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
  CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION,
} from "./prompts";

const writingStyleService = require("../../services/writingStyle.services");

const MAX_SEO_DESCRIPTION = 160;
const MAX_COVER_QUERY = 80;

export class OutlineGeneratorService {
  private isNonFallbackError(err: unknown): boolean {
    if (!err) return false;
    if (err instanceof ConcurrencyLimitError || (err as any)?.code === "CONCURRENCY_LIMIT_EXCEEDED") {
      return true;
    }
    const status = (err as any)?.status;
    if (status === 400 || status === 403 || status === 404) {
      return true;
    }
    const classified = classifyAIError(err);
    return (
      classified.category === "quota_exceeded" ||
      classified.category === "auth_error" ||
      classified.category === "invalid_request" ||
      classified.category === "cancelled"
    );
  }

  /**
   * Generates a comprehensive, logically sequenced content outline.
   */
  async generateOutline(
    input: OutlineGeneratorInput,
    options: {
      userId?: string;
      signal?: AbortSignal;
      brandVoice?: Partial<BrandVoiceProfile>;
      brandVoiceId?: string;
    } = {}
  ): Promise<ContentOutline> {
    const parseResult = OutlineGeneratorInputSchema.safeParse(input);
    if (!parseResult.success) {
      const firstIssue = parseResult.error.issues[0];
      const pathLabel = firstIssue?.path?.length ? firstIssue.path.join(".") : "input";
      const validationErr = new Error(
        `Invalid outline input (${pathLabel}): ${firstIssue?.message || "schema validation failed"}`
      ) as Error & { status: number; code: string };
      validationErr.status = 400;
      validationErr.code = "VALIDATION_ERROR";
      throw validationErr;
    }
    const validated = parseResult.data;
    const { idea, contentBrief, language = "en" } = validated;

    const promptInput = {
      ideaTitle: idea.title,
      ideaHook: idea.hook || idea.title,
      contentType: idea.contentType || "guide",
      searchIntent: idea.searchIntent || "informational",
      category: contentBrief.category || idea.category || "General",
      targetAudience:
        contentBrief.targetAudience && contentBrief.targetAudience.length > 0
          ? contentBrief.targetAudience.join(", ")
          : idea.targetAudience || "General readers",
      tone: contentBrief.tone || "Technical",
      length: contentBrief.length || "Medium — 1,500–2,500 words",
      objective: contentBrief.objective || "Educate",
      format: resolveArticleFormat(contentBrief.format, idea.contentType),
      angle: formatAngle(contentBrief.angle) || "Not specified",
      authorInput: contentBrief.authorInput || "None",
      writingStyle: (await writingStyleService.getPromptBlock(options.userId, language)) || "None",
    };

    try {
      const facadeResult = await executePlanning<ContentOutline>({
        scope: "content_studio",
        featureId: "content_studio_outline",
        promptName: CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
        promptVersion: CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION,
        input: promptInput,
        context: { language },
        ...(options.userId ? { userId: options.userId } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.brandVoice !== undefined ? { brandVoice: options.brandVoice } : {}),
        ...(options.brandVoiceId !== undefined ? { brandVoiceId: options.brandVoiceId } : {}),
        responseFormat: "json",
      });

      if (facadeResult.data && Array.isArray(facadeResult.data.sections)) {
        return this.withChoices(facadeResult.data);
      }
      if (facadeResult.error && this.isNonFallbackError(facadeResult.error)) {
        throw facadeResult.error;
      }
    } catch (err: any) {
      if (this.isNonFallbackError(err)) {
        throw err;
      }
      console.warn(
        `[OutlineGeneratorService] Facade execution failed (${err.message}), falling back to governed provider call.`
      );
    }

    return this.fallbackDirectGeneration(promptInput, language, options);
  }

  /** Keeps usable suggestions only. A missing list must not fail an otherwise good outline. */
  private withChoices(outline: ContentOutline): ContentOutline {
    if (!outline) return outline;
    const texts = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
        : [];
    const { opening: _unchosen, seoDescription, coverQuery, ...rest } = outline;
    const text = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
    const description = text(seoDescription);
    const query = text(coverQuery);
    return {
      ...rest,
      ...(Array.isArray(rest.sections) && {
        sections: rest.sections.map(({ visual, ...section }) => {
          const planned = SectionVisualSchema.safeParse(visual);
          return planned.success ? { ...section, visual: planned.data } : section;
        }),
      }),
      // A description that is too long would be cut in the middle of a sentence
      ...(description && description.length <= MAX_SEO_DESCRIPTION && { seoDescription: description }),
      ...(query && query.length <= MAX_COVER_QUERY && { coverQuery: query }),
      titleOptions: [...new Set([...texts([outline.title]), ...texts(outline.titleOptions)])].slice(0, 5),
      openingOptions: [...new Set(texts(outline.openingOptions))].slice(0, 3),
    };
  }

  private async fallbackDirectGeneration(
    promptInput: Record<string, string>,
    language: string,
    options: {
      userId?: string;
      signal?: AbortSignal;
      brandVoice?: Partial<BrandVoiceProfile>;
      brandVoiceId?: string;
    } = {}
  ): Promise<ContentOutline> {
    let provider;
    try {
      provider = providerRegistry.getDefault();
    } catch {
      throw new Error("No AI provider registered in providerRegistry");
    }

    const explicitBV = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: options.userId,
      brandVoice: options.brandVoice,
      brandVoiceId: options.brandVoiceId,
    });
    const bvInstructions = explicitBV
      ? BrandVoiceService.formatPromptInstructions(explicitBV)
      : "";

    let messages: Array<{ role: "system" | "user"; content: string }>;
    try {
      const promptDef = await promptRegistry.get(
        CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
        CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION
      );
      const vars = promptRegistry.validateVariables(promptDef, promptInput);
      const builder = new PromptBuilder()
        .role(promptDef.system || "")
        .context(`Target Language: ${language}`)
        .userInput(promptDef.user);
      if (bvInstructions) {
        builder.constraint(bvInstructions);
      }
      const built = builder.build(vars, { strict: true });
      messages = [
        { role: "system", content: built.system },
        { role: "user", content: built.user },
      ];
    } catch {
      const systemPrompt = [
        `You are an expert technical editorial director for OpenIdear. Return ONLY valid JSON matching { title, introduction, sections, conclusion, faq }.`,
        bvInstructions,
      ]
        .filter(Boolean)
        .join("\n\n");
      messages = [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Title: ${promptInput.ideaTitle}\nHook: ${promptInput.ideaHook}\nAudience: ${promptInput.targetAudience}\nTone: ${promptInput.tone}\nLength: ${promptInput.length}\nObjective: ${promptInput.objective}\nFormat: ${promptInput.format}\nAngle:\n${promptInput.angle}\nAuthor's input:\n${promptInput.authorInput}`,
        },
      ];
    }

    const response = await executeProviderWithPolicy(
      ({ signal }) =>
        provider.generateJSON<ContentOutline>(
          messages,
          {
            temperature: 0.4,
            maxOutputTokens: 8192,
            signal,
          }
        ),
      {
        maxAttempts: 2,
        attemptTimeoutMs: 30_000,
        maxTotalDurationMs: 45_000,
        userId: options.userId,
        workload: "ai_text",
        signal: options.signal,
        metadata: {
          featureId: "content_studio_outline",
          provider: provider.id,
          model: "fast",
          operation: "outline_fallback",
        },
      }
    );

    return this.withChoices(response.data);
  }
}

export const outlineGeneratorService = new OutlineGeneratorService();
