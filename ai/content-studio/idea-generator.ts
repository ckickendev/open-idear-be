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
  aiExecutionFacade,
  classifyAIError,
  ConcurrencyLimitError,
  executeProviderWithPolicy,
} from "../execution";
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
  type ArticleInventorySummary,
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

    try {
      const facadeResult = await aiExecutionFacade.execute<{ ideas: ContentIdea[] }>({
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
        defaultModel: "fast",
      });

      if (facadeResult.data && Array.isArray(facadeResult.data.ideas)) {
        rawIdeas = facadeResult.data.ideas;
      } else if (facadeResult.error && this.isNonFallbackError(facadeResult.error)) {
        throw facadeResult.error;
      }
    } catch (err: any) {
      if (this.isNonFallbackError(err)) {
        throw err;
      }
      console.warn(
        `[IdeaGeneratorService] Facade execution failed (${err.message}), falling back to governed provider call.`
      );
      try {
        rawIdeas = await this.fallbackDirectGeneration(
          topic,
          contentGoal,
          numberOfIdeas,
          categoriesHint,
          existingTitlesText,
          intelligenceContext,
          language,
          options
        );
      } catch (directErr: any) {
        if (this.isNonFallbackError(directErr)) {
          throw directErr;
        }
        console.warn(
          `[IdeaGeneratorService] Governed fallback call failed (${directErr.message}), using strategic fallback ideas.`
        );
        rawIdeas = this.generateStrategicFallbackIdeas(topic, contentGoal, numberOfIdeas);
      }
    }

    if (!rawIdeas || rawIdeas.length === 0) {
      rawIdeas = this.generateStrategicFallbackIdeas(topic, contentGoal, numberOfIdeas);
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

  private async fallbackDirectGeneration(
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
            maxOutputTokens: 3000,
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
          operation: "ideas_fallback",
        },
      }
    );

    return Array.isArray(response.data?.ideas) ? response.data.ideas : [];
  }

  private generateStrategicFallbackIdeas(
    topic: string,
    _goal: string,
    count: number
  ): ContentIdea[] {
    // Generic dynamic topic fallback (zero fabricated existing inventory claims)
    const genericTemplates: Array<Omit<ContentIdea, "id">> = [
      {
        title: `Comprehensive Guide to ${topic}: Architecture & Best Practices`,
        hook: `A definitive foundational guide covering core concepts, real-world patterns, and mental models for ${topic}.`,
        contentType: "guide",
        category: "Technology",
        targetAudience: "Software Engineers & Tech Leads",
        difficulty: "intermediate",
        searchIntent: "informational",
        keywords: [topic, "Architecture", "Best Practices", "Foundations"],
        contentRole: "pillar",
        contentRelationship: "content_gap",
        isNextLogicalArticle: true,
        nextLogicalReason: `Cornerstone pillar asset to establish primary topical authority for ${topic}.`,
      },
      {
        title: `Common Anti-Patterns and Costly Mistakes in ${topic}`,
        hook: `Identify subtle architectural traps, performance degradation points, and maintenance nightmares before they reach production.`,
        contentType: "explainer",
        category: "Technology",
        targetAudience: "Practitioners",
        difficulty: "intermediate",
        searchIntent: "informational",
        keywords: [topic, "Anti-Patterns", "Troubleshooting", "Pitfalls"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `${topic} Performance Benchmarks and Optimization Strategies`,
        hook: `Practical data-driven profiling techniques to squeeze maximum throughput and efficiency from ${topic}.`,
        contentType: "guide",
        category: "Technology",
        targetAudience: "Advanced Developers",
        difficulty: "advanced",
        searchIntent: "informational",
        keywords: [topic, "Performance", "Benchmarks", "Optimization"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `Comparing Top Frameworks & Alternatives for ${topic}`,
        hook: `An objective evaluation matrix analyzing trade-offs, developer experience, and long-term ecosystem health.`,
        contentType: "comparison",
        category: "Technology",
        targetAudience: "Decision Makers & Architects",
        difficulty: "intermediate",
        searchIntent: "commercial",
        keywords: [topic, "Comparison", "Trade-Offs", "Evaluation"],
        contentRole: "supporting",
        contentRelationship: "comparison",
      },
      {
        title: `Step-by-Step Production Deployment Tutorial for ${topic}`,
        hook: `From local development to zero-downtime production deployment with automated monitoring and resilience.`,
        contentType: "tutorial",
        category: "Technology",
        targetAudience: "DevOps & Fullstack Engineers",
        difficulty: "intermediate",
        searchIntent: "informational",
        keywords: [topic, "Production", "Deployment", "Tutorial"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `The Future of ${topic}: Emerging Trends and Roadmap`,
        hook: `Where is the ecosystem heading over the next 3 years and how to future-proof your tech stack.`,
        contentType: "news",
        category: "Technology",
        targetAudience: "Tech Enthusiasts & Founders",
        difficulty: "beginner",
        searchIntent: "informational",
        keywords: [topic, "Future Trends", "Ecosystem", "Innovation"],
        contentRole: "supporting",
        contentRelationship: "new_topic",
      },
      {
        title: `Real-World Case Study: Scaling ${topic} Under Heavy Load`,
        hook: `How real engineering teams addressed bottlenecks, latency spikes, and data consistency challenges with ${topic}.`,
        contentType: "case_study",
        category: "Technology",
        targetAudience: "System Architects",
        difficulty: "advanced",
        searchIntent: "informational",
        keywords: [topic, "Case Study", "High Scale", "Reliability"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `Security Checklist & Vulnerability Hardening in ${topic}`,
        hook: `Crucial configuration guardrails, threat model considerations, and access control patterns.`,
        contentType: "guide",
        category: "Technology",
        targetAudience: "Security Engineers",
        difficulty: "advanced",
        searchIntent: "informational",
        keywords: [topic, "Security", "Hardening", "Threat Model"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `Top 10 Essential Tools & Utilities for ${topic} Developers`,
        hook: `Supercharge your daily workflow with these highly vetted extensions, CLIs, and profiling instruments.`,
        contentType: "listicle",
        category: "Technology",
        targetAudience: "Developers",
        difficulty: "beginner",
        searchIntent: "commercial",
        keywords: [topic, "Tools", "Developer Experience", "Workflow"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
      {
        title: `Migrating to Modern ${topic}: A Pragmatic Transition Blueprint`,
        hook: `How to decouple legacy components and transition smoothly without disrupting user-facing operations.`,
        contentType: "guide",
        category: "Technology",
        targetAudience: "Engineering Managers",
        difficulty: "intermediate",
        searchIntent: "informational",
        keywords: [topic, "Migration", "Refactoring", "Legacy Upgrade"],
        contentRole: "supporting",
        contentRelationship: "content_gap",
      },
    ];

    return genericTemplates.slice(0, count).map((t, idx) => ({
      ...t,
      id: `generic-idea-${idx + 1}-${Date.now()}`,
    }));
  }
}

export const ideaGeneratorService = new IdeaGeneratorService();
