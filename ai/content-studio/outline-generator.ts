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
  aiExecutionFacade,
  classifyAIError,
  ConcurrencyLimitError,
  executeProviderWithPolicy,
} from "../execution";
import { providerRegistry } from "../provider";
import { promptRegistry, PromptBuilder } from "../prompt";
import { BrandVoiceService, type BrandVoiceProfile } from "../brand-voice";
import {
  OutlineGeneratorInputSchema,
  type ContentOutline,
  type OutlineGeneratorInput,
} from "./schemas";
import {
  CONTENT_STUDIO_OUTLINE_PROMPT_NAME,
  CONTENT_STUDIO_OUTLINE_PROMPT_ACTIVE_VERSION,
} from "./prompts";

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
    };

    try {
      const facadeResult = await aiExecutionFacade.execute<ContentOutline>({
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
        defaultModel: "fast",
      });

      if (facadeResult.data && Array.isArray(facadeResult.data.sections)) {
        return facadeResult.data;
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
          content: `Title: ${promptInput.ideaTitle}\nHook: ${promptInput.ideaHook}\nAudience: ${promptInput.targetAudience}\nTone: ${promptInput.tone}\nLength: ${promptInput.length}\nObjective: ${promptInput.objective}`,
        },
      ];
    }

    const response = await executeProviderWithPolicy(
      ({ signal }) =>
        provider.generateJSON<ContentOutline>(
          messages,
          {
            temperature: 0.4,
            maxOutputTokens: 4000,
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

    return response.data;
  }
}

export const outlineGeneratorService = new OutlineGeneratorService();
