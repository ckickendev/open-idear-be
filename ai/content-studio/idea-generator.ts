// =============================================================================
//  AI CONTENT STUDIO — IDEA GENERATOR SERVICE
//  ai/content-studio/idea-generator.ts
//
//  Design Decisions:
//  - Leverages existing inventory intelligence to generate diverse, non-duplicate ideas.
//  - Executes via aiExecutionFacade with prompt templates and zod validation.
//  - Attaches duplicate risk assessment and content relationships to each idea.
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
  CONTENT_STUDIO_IDEAS_PROMPT_NAME,
  CONTENT_STUDIO_IDEAS_PROMPT_ACTIVE_VERSION,
} from "./prompts";
import {
  type ContentIdea,
  type ContentIntelligence,
  type GenerateIdeasInput,
  GenerateIdeasInputSchema,
} from "./schemas";
import {
  contentInventoryService,
} from "./content-inventory.service";

export interface GenerateIdeasResult {
  ideas: ContentIdea[];
  intelligence: ContentIntelligence;
}

export class IdeaGeneratorService {
  /**
   * Generates structured, diverse content ideas informed by inventory intelligence.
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
    input: GenerateIdeasInput,
    options: {
      userId?: string;
      signal?: AbortSignal;
      brandVoice?: Partial<BrandVoiceProfile>;
      brandVoiceId?: string;
    } = {}
  ): Promise<GenerateIdeasResult> {
    const validated = GenerateIdeasInputSchema.parse(input);
    const { topic, contentGoal, numberOfIdeas, existingCategories, language = "en" } = validated;

    // 1. Inspect existing published inventory
    const inventoryResult = await contentInventoryService.inspectInventory(
      topic,
      options.userId ? { userId: options.userId } : {}
    );
    const { matchedArticles, intelligence } = inventoryResult;

    // 2. Prepare prompt execution variables
    const existingTitlesText =
      matchedArticles.length > 0
        ? matchedArticles.map((a) => `- ${a.title} (${a.category || "General"})`).join("\n")
        : "None (new topic area)";

    const categoriesHint =
      existingCategories && existingCategories.length > 0
        ? existingCategories.join(", ")
        : inventoryResult.allCategories.join(", ") || "General";

    const intelligenceContext = intelligence?.summary || "None";

    let rawIdeas: ContentIdea[] = [];
    let lastError: any;

    try {
      const facadeResult = await executePlanning<{ ideas: ContentIdea[] }>({
        scope: "content_studio",
        featureId: "content_studio_ideas",
        promptName: CONTENT_STUDIO_IDEAS_PROMPT_NAME,
        promptVersion: CONTENT_STUDIO_IDEAS_PROMPT_ACTIVE_VERSION,
        input: {
          topic,
          contentGoal,
          numberOfIdeas,
          existingCategories: categoriesHint,
          existingInventoryContext: existingTitlesText,
          contentIntelligenceContext: intelligenceContext,
        },
        context: { language },
        ...(options.userId ? { userId: options.userId } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.brandVoice !== undefined ? { brandVoice: options.brandVoice } : {}),
        ...(options.brandVoiceId !== undefined ? { brandVoiceId: options.brandVoiceId } : {}),
        responseFormat: "json",
      });

      if (facadeResult.data && Array.isArray(facadeResult.data.ideas)) {
        rawIdeas = this.usableIdeas(facadeResult.data.ideas);
      } else if (facadeResult.error) {
        throw facadeResult.error;
      }
    } catch (err: any) {
      if (this.isNonFallbackError(err)) {
        throw err;
      }
      lastError = err;
    }

    // The facade reports a malformed AI reply as a result without data, not as an exception,
    // so retry whenever there are no usable ideas.
    if (rawIdeas.length === 0) {
      console.warn(
        `[IdeaGeneratorService] First attempt returned no usable ideas (${lastError?.message?.slice(0, 120) || "empty result"}). Retrying once.`
      );
      try {
        rawIdeas = this.usableIdeas(
          await this.retryDirectGeneration(
            topic,
            contentGoal,
            numberOfIdeas,
            categoriesHint,
            existingTitlesText,
            intelligenceContext,
            language,
            options
          )
        );
      } catch (retryErr: any) {
        if (this.isNonFallbackError(retryErr)) {
          throw retryErr;
        }
        lastError = retryErr;
      }
    }

    // Never substitute template ideas: they lead to generic articles and hide the failure
    if (rawIdeas.length === 0) {
      throw this.ideasUnavailableError(lastError);
    }

    // 3. Post-process ideas: strategic role, next-logical recommendation, internal linking & duplicate checks
    const nextRecTitle = (intelligence.nextLogicalRecommendation?.articleTitle || "").toLowerCase();
    let hasAssignedNextLogical = false;

    const processedIdeas: ContentIdea[] = rawIdeas.map((idea, idx) => {
      const duplicateRisk = contentInventoryService.checkDuplicateRisk(
        idea.title,
        matchedArticles
      );

      const hasRelated = Boolean(
        idea.relatedArticleTitle || (matchedArticles[0] && matchedArticles[0].title)
      );
      const relatedArticle =
        matchedArticles.find((a) => a.title === idea.relatedArticleTitle) ||
        (hasRelated ? matchedArticles[0] : undefined);

      // Determine Pillar vs Supporting role
      const isPillar =
        idea.contentRole === "pillar" ||
        (idx === 0 && (idea.contentType === "guide" || idea.title.toLowerCase().includes("guide"))) ||
        idea.title.toLowerCase().includes("ultimate") ||
        idea.title.toLowerCase().includes("complete guide");
      const contentRole = isPillar ? "pillar" : "supporting";

      // Match Next Logical Article recommendation in cluster strategy
      const titleLower = idea.title.toLowerCase();
      let isNextLogical = false;
      if (!hasAssignedNextLogical) {
        if (
          idea.isNextLogicalArticle === true ||
          (Boolean(nextRecTitle) && titleLower.includes(nextRecTitle))
        ) {
          isNextLogical = true;
          hasAssignedNextLogical = true;
        }
      }

      const nextLogicalReason = isNextLogical
        ? idea.nextLogicalReason ||
          intelligence.nextLogicalRecommendation?.rationale ||
          "Recommended next logical step to fill the highest-impact cluster authority gap."
        : undefined;

      // Internal Linking Suggestions (strictly derived from real matched DB articles; never fabricated)
      let internalLinkingSuggestions = (idea.internalLinkingSuggestions || []).filter((s) =>
        matchedArticles.some((art) => art.slug === s.articleSlug)
      );
      if (internalLinkingSuggestions.length === 0 && matchedArticles.length > 0) {
        internalLinkingSuggestions = matchedArticles.slice(0, 2).map((art, aIdx) => ({
          direction: (aIdx === 0 ? "inbound" : "outbound") as "inbound" | "outbound",
          articleTitle: art.title,
          articleSlug: art.slug,
          recommendedAnchorText: art.title.split(/[:(?]/)[0].trim().slice(0, 32),
          strategicReason:
            contentRole === "pillar"
              ? `Pillar article consolidates topical link equity from "${art.title}"`
              : `Supporting article links up to authoritative cornerstone "${art.title}"`,
        }));
      }

      return {
        ...idea,
        id: idea.id || `idea-${idx + 1}-${Date.now()}`,
        contentRole,
        isNextLogicalArticle: isNextLogical,
        nextLogicalReason,
        duplicateRisk,
        contentRelationship:
          idea.contentRelationship ||
          (duplicateRisk.isDuplicateRisk
            ? "supports_existing"
            : matchedArticles.length === 0
            ? "new_topic"
            : "content_gap"),
        relatedArticleTitle: relatedArticle?.title,
        relatedArticleSlug: relatedArticle?.slug,
        internalLinkingSuggestions,
      };
    });

    // Ensure at least one idea is marked as the next logical article if none matched above
    if (!hasAssignedNextLogical && processedIdeas.length > 0) {
      const topGapIdx = processedIdeas.findIndex((i) => i.contentRelationship === "content_gap");
      const targetIdx = topGapIdx >= 0 ? topGapIdx : 0;
      processedIdeas[targetIdx].isNextLogicalArticle = true;
      processedIdeas[targetIdx].nextLogicalReason =
        intelligence.nextLogicalRecommendation?.rationale ||
        "Strategically prioritized to expand OpenIdear's topical coverage.";
    }

    return {
      ideas: processedIdeas,
      intelligence,
    };
  }

  private usableIdeas(ideas: ContentIdea[]): ContentIdea[] {
    return ideas.filter((idea) => typeof idea?.title === "string" && idea.title.trim());
  }

  private ideasUnavailableError(cause: unknown): Error {
    const { category } = classifyAIError(cause);
    const busy = category === "service_unavailable" || category === "rate_limited" || category === "timeout";
    return Object.assign(
      new Error(
        busy
          ? "The AI service is busy right now. Please wait a moment and try again."
          : "The AI did not return usable ideas, even after a retry. Please try again."
      ),
      { status: busy ? 503 : 502, code: "IDEAS_UNAVAILABLE", cause }
    );
  }

  private async retryDirectGeneration(
    topic: string,
    goal: string,
    count: number,
    categoriesHint: string,
    existingArticles: string,
    intelligenceContext: string,
    language: string,
    options: {
      userId?: string;
      signal?: AbortSignal;
      brandVoice?: Partial<BrandVoiceProfile>;
      brandVoiceId?: string;
    } = {}
  ): Promise<ContentIdea[]> {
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
        CONTENT_STUDIO_IDEAS_PROMPT_NAME,
        CONTENT_STUDIO_IDEAS_PROMPT_ACTIVE_VERSION
      );
      const vars = promptRegistry.validateVariables(promptDef, {
        topic,
        contentGoal: goal,
        numberOfIdeas: count,
        existingCategories: categoriesHint,
        existingInventoryContext: existingArticles,
        contentIntelligenceContext: intelligenceContext,
      });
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
      const fallbackSystem = [
        `You are an editorial director and SEO strategist for OpenIdear. Generate ${count} structured content ideas for the topic "${topic}" with goal "${goal}". Return ONLY valid JSON with an "ideas" array.`,
        bvInstructions,
      ]
        .filter(Boolean)
        .join("\n\n");
      messages = [
        { role: "system", content: fallbackSystem },
        {
          role: "user",
          content: `Topic: ${topic}\nLanguage: ${language}\nGoal: ${goal}\nNumber of ideas: ${count}\nCategories: ${categoriesHint}\nExisting articles:\n${existingArticles}`,
        },
      ];
    }

    const response = await executeProviderWithPolicy(
      ({ signal }) =>
        provider.generateJSON<{ ideas: ContentIdea[] }>(
          messages,
          {
            temperature: 0.7,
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
          featureId: "content_studio_ideas",
          provider: provider.id,
          model: "fast",
          operation: "ideas_retry",
        },
      }
    );

    return Array.isArray(response.data?.ideas) ? response.data.ideas : [];
  }
}

export const ideaGeneratorService = new IdeaGeneratorService();
