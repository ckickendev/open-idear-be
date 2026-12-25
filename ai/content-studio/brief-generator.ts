// =============================================================================
//  AI CONTENT STUDIO — BRIEF GENERATOR SERVICE
//  ai/content-studio/brief-generator.ts
//
//  Design Decisions:
//  - Transforms a chosen content idea into a structured editorial brief.
//  - Generates targetAudience, tone, length, category, and objective.
//  - Executes via aiExecutionFacade with prompt templates and zod validation.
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
  CONTENT_STUDIO_BRIEF_PROMPT_NAME,
  CONTENT_STUDIO_BRIEF_PROMPT_ACTIVE_VERSION,
} from "./prompts";
import {
  type ContentBrief,
  type GenerateBriefInput,
  GenerateBriefInputSchema,
  normalizeAngle,
  normalizeInputStarters,
  resolveArticleFormat,
} from "./schemas";

export class BriefGeneratorService {
  /**
   * Generates a structured editorial brief from a selected content idea.
   */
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

  async generate(
    input: GenerateBriefInput,
    options: {
      userId?: string;
      signal?: AbortSignal;
      brandVoice?: Partial<BrandVoiceProfile>;
      brandVoiceId?: string;
    } = {}
  ): Promise<ContentBrief> {
    const validated = GenerateBriefInputSchema.parse(input);
    const { idea, existingCategories, language = "en" } = validated;

    const categoriesHint =
      existingCategories && existingCategories.length > 0
        ? existingCategories.join(", ")
        : "None provided";

    const promptInput = {
      title: idea.title,
      hook: idea.hook || idea.title,
      contentType: idea.contentType || "guide",
      category: idea.category || "General",
      targetAudience: idea.targetAudience || "General readers",
      difficulty: idea.difficulty || "intermediate",
      searchIntent: idea.searchIntent || "informational",
      keywords: (idea.keywords && idea.keywords.length > 0 ? idea.keywords.join(", ") : idea.title),
      existingCategories: categoriesHint,
      authorInput: validated.authorInput || "None",
    };

    try {
      const facadeResult = await executePlanning<ContentBrief>({
        scope: "content_studio",
        featureId: "content_studio_brief",
        promptName: CONTENT_STUDIO_BRIEF_PROMPT_NAME,
        promptVersion: CONTENT_STUDIO_BRIEF_PROMPT_ACTIVE_VERSION,
        input: promptInput,
        context: { language },
        ...(options.userId ? { userId: options.userId } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.brandVoice !== undefined ? { brandVoice: options.brandVoice } : {}),
        ...(options.brandVoiceId !== undefined ? { brandVoiceId: options.brandVoiceId } : {}),
        responseFormat: "json",
      });

      if (facadeResult.data && facadeResult.data.targetAudience) {
        return this.withPlanning(facadeResult.data, promptInput.contentType);
      }
      if (facadeResult.error && this.isNonFallbackError(facadeResult.error)) {
        throw facadeResult.error;
      }
    } catch (err: any) {
      if (this.isNonFallbackError(err)) {
        throw err;
      }
      console.warn(
        `[BriefGeneratorService] Facade execution failed (${err.message}), falling back to governed provider call.`
      );
    }

    return this.fallbackDirectGeneration(promptInput, language, options);
  }

  private withPlanning(brief: ContentBrief, contentType?: string): ContentBrief {
    if (!brief) return brief;
    // authorInput belongs to the author, so ignore one the AI may have written
    const { authorInput: _ignored, ...rest } = brief;
    return {
      ...rest,
      format: resolveArticleFormat(brief.format, contentType),
      angle: normalizeAngle(brief.angle),
      inputStarters: normalizeInputStarters(brief.inputStarters),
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
  ): Promise<ContentBrief> {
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
        CONTENT_STUDIO_BRIEF_PROMPT_NAME,
        CONTENT_STUDIO_BRIEF_PROMPT_ACTIVE_VERSION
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
        `You are an expert editorial planner for OpenIdear. Generate a structured Content Brief in JSON ({ targetAudience, tone, length, category, objective, format, angle: { reader, question, opinion, surprise }, inputStarters: first-person lines with ___ for every fact }).`,
        bvInstructions,
      ]
        .filter(Boolean)
        .join("\n\n");
      messages = [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Title: ${promptInput.title}\nHook: ${promptInput.hook}\nCategory: ${promptInput.category}\nKeywords: ${promptInput.keywords}\nAvailable System Categories: ${promptInput.existingCategories}\nAuthor's input: ${promptInput.authorInput}`,
        },
      ];
    }

    const response = await executeProviderWithPolicy(
      ({ signal }) =>
        provider.generateJSON<ContentBrief>(
          messages,
          {
            temperature: 0.3,
            maxOutputTokens: 2500,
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
          featureId: "content_studio_brief",
          provider: provider.id,
          model: "fast",
          operation: "brief_fallback",
        },
      }
    );

    return this.withPlanning(response.data, promptInput.contentType);
  }
}

export const briefGeneratorService = new BriefGeneratorService();
