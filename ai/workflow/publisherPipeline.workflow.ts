// =============================================================================
//  PUBLISHER PIPELINE WORKFLOW
//  ai/workflow/publisherPipeline.workflow.ts
//
//  One-call server-side pipeline for the "Publish by AI" feature:
//    1. PlannerAgent     → structured outline (title, keywords, sections)
//    2. WriterAgent      → full Markdown article (non-streaming)
//    3. ContentStructure → ArticleBlock[] structured content
//    4. SEO derivation   → slug, description, tags from plan data
//
//  Design Decisions:
//  - Single synchronous execute() — no client-side orchestration needed.
//  - Reuses existing agents/services without duplicating AI logic.
//  - Returns a fully typed PublisherPipelineResult ready for the editor.
// =============================================================================

import { PlannerAgent } from "../agent/planner.agent";
import { WriterAgent } from "../agent/writer.agent";
import type { ImageSuggestion, VisualSuggestion } from "../agent/writer.schema";
import { ContentStructureService, type ArticleBlock } from "../content/contentStructure.service";
import { ContentGenerationOrchestrator } from "./contentGeneration.orchestrator";
import {
  createExecutionContext,
  type CanonicalExecutionContext,
} from "../agent/canonical";
import type { BrandVoiceProfile } from "../brand-voice";

// ─── Input / Output Types ─────────────────────────────────────────────────────

export interface PublisherPipelineInput {
  /** The user-supplied article topic. Required. */
  readonly topic: string;
  /** Target audience for the article. Defaults to "developers". */
  readonly audience?: string;
  /** Goal / purpose of the article. Defaults to "educate". */
  readonly goal?: string;
  /** Writing tone. Defaults to "informative". */
  readonly tone?: string;
  /** Article length target. Defaults to "medium". */
  readonly length?: string;
  /** Content category. Defaults to "general". */
  readonly category?: string;
  /** Optional extra instructions for the writer. */
  readonly additionalInstructions?: string;
  /** Target language/locale (e.g. 'en', 'vi'). Defaults to 'en'. */
  readonly language?: string;
  /** Verified authenticated userId from req.userInfo._id */
  readonly userId?: string;
  /** Target article/draft ID if operating on an existing Post */
  readonly articleId?: string;
  /** Explicitly selected inline BrandVoice profile (never auto-defaulted) */
  readonly brandVoice?: Partial<BrandVoiceProfile>;
  /** Explicitly selected saved BrandVoice profile ID */
  readonly brandVoiceId?: string;
  /** Per-invocation correlation ID */
  readonly requestId?: string;
  /** Registered feature identifier (defaults to 'publish_by_ai') */
  readonly featureId?: string;
  /** Optional workflow correlation ID */
  readonly workflowId?: string;
}

export interface PublisherPipelineResult {
  /** Generated article title from the planner. */
  readonly title: string;
  /** URL-safe slug derived from the title. */
  readonly slug: string;
  /** Short SEO meta description (≤160 chars) from the start of the article. */
  readonly description: string;
  /** Suggested content category. */
  readonly category: string;
  /** Keyword tags from the planner. */
  readonly tags: string[];
  /** Structured ArticleBlock[] array ready for the editor. */
  readonly blocks: ArticleBlock[];
  /** Raw Markdown from the WriterAgent (kept for autosave and editor context). */
  readonly markdown: string;
  /** All keywords from the planner (superset of tags). */
  readonly keywords: string[];
  /** Estimated reading time in minutes. */
  readonly estimatedReadingTime: number;
  /** Optional AI section visual suggestions */
  readonly imageSuggestions?: ImageSuggestion[];
  /** Structured visual suggestions with classification, rationale and confidence */
  readonly visualSuggestions?: VisualSuggestion[];
}

// ─── Workflow ─────────────────────────────────────────────────────────────────

export class PublisherPipelineWorkflow {
  private readonly orchestrator: ContentGenerationOrchestrator;

  constructor(plannerAgent?: PlannerAgent, writerAgent?: WriterAgent) {
    this.orchestrator = new ContentGenerationOrchestrator({
      ...(plannerAgent !== undefined && { plannerAgent }),
      ...(writerAgent !== undefined && { writerAgent }),
    });
  }

  /**
   * Executes the full publisher pipeline via the canonical ContentGenerationOrchestrator.
   * Preserves exact PublisherPipelineResult contract for existing callers.
   */
  public async execute(
    input: PublisherPipelineInput,
    signal?: AbortSignal,
    executionContext?: CanonicalExecutionContext
  ): Promise<PublisherPipelineResult> {
    const resolvedCtx =
      executionContext ??
      createExecutionContext({
        verifiedUserId: input.userId,
        articleId: input.articleId,
        locale: input.language,
        requestId: input.requestId,
        featureId: input.featureId || "publish_by_ai",
        workflowId: input.workflowId,
        brandVoice: input.brandVoice,
        brandVoiceId: input.brandVoiceId,
        signal,
      });

    const generated = await this.orchestrator.generateFromTopic(
      {
        topic: input.topic,
        audience: input.audience ?? "developers",
        goal: input.goal ?? "educate",
        tone: input.tone ?? "informative",
        length: input.length ?? "medium",
        category: input.category ?? "general",
        additionalInstructions: input.additionalInstructions ?? "",
      },
      resolvedCtx
    );

    // Ensure blocks are populated even if a mocked WriterAgent omitted includeBlocks processing
    const blocks =
      generated.blocks.length > 0
        ? generated.blocks
        : (ContentStructureService.buildArticleStructure({ markdown: generated.markdown }).blocks as ArticleBlock[]);

    return {
      title: generated.title,
      slug: generated.slug,
      description: generated.description,
      category: generated.category,
      tags: generated.tags,
      blocks,
      markdown: generated.markdown,
      keywords: generated.keywords,
      estimatedReadingTime: generated.estimatedReadingTime,
      imageSuggestions: generated.imageSuggestions,
      visualSuggestions: generated.visualSuggestions,
    };
  }
}
