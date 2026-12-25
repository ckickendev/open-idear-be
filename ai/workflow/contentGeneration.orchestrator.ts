// =============================================================================
//  CANONICAL CONTENT GENERATION ORCHESTRATOR (Sprint 3 WP5.1B)
//  ai/workflow/contentGeneration.orchestrator.ts
//
//  Single canonical backend orchestration boundary for:
//    Topic / Selected Idea -> PlannerAgent / OutlineAgent -> WriterAgent ->
//    Sanitized Authoritative HTML + Auxiliary Markdown + blocks-v1
//
//  Invariants:
//  - Uses CanonicalExecutionContext per invocation (zero mutable shared state).
//  - Propagates verified userId, explicit BrandVoice, locale, articleId,
//    requestId, featureId, and AbortSignal across every stage.
//  - Never fabricates fallback content on provider errors.
//  - Never publishes automatically (`published: false` until explicit human approval).
// =============================================================================

import { PlannerAgent, type PlannerInput } from "../agent/planner.agent";
import type { PlannerOutline } from "../agent/planner.schema";
import { OutlineAgent } from "../agent/outline.agent";
import { ResearchAgent } from "../agent/research.agent";
import { FactCheckAgent } from "../agent/factCheck.agent";
import { AEOOptimizerAgent } from "../agent/aeoOptimizer.agent";
import { WriterAgent, withMarkdown, type ExtendedWriterOutput } from "../agent/writer.agent";
import { editArticle } from "../content-studio/article-editor";
import type { ImageSuggestion, VisualSuggestion } from "../agent/writer.schema";
import type { ContentBrief, ContentIdea, ContentOutline } from "../content-studio/schemas";
import { evidenceValidationService, type ResearchReport, type FactCheckReport, type AEOReport } from "../research";
import type { ArticleBlock } from "../content/contentStructure.service";
import {
  toAgentOptions,
  type CanonicalExecutionContext,
} from "../agent/canonical";
import {
  WorkflowCheckpointService,
  workflowCheckpointService,
  computeStageIdempotencyKey,
  type WorkerLease,
} from "./workflowCheckpoint.service";
import type { WorkflowCheckpointPayload } from "./workflowCheckpoint.schema";

export interface TopicGenerationInput {
  readonly topic: string;
  readonly audience?: string;
  readonly goal?: string;
  readonly tone?: string;
  readonly length?: string;
  readonly category?: string;
  readonly additionalInstructions?: string;
  /** Opt-in WP6.1 external web research before planning & writing */
  readonly enableResearch?: boolean;
  readonly researchQuery?: string;
  /** Opt-in WP6.3 evidence-grounded fact-check after writing */
  readonly enableFactCheck?: boolean;
  /** Opt-in WP6.4 deterministic AEO analysis after fact-check */
  readonly enableAEO?: boolean;
  /** Optional user-selected writer model override (validated against server allowlist) */
  readonly modelOverride?: string;
}

export interface BriefGenerationInput {
  readonly idea: ContentIdea;
  readonly contentBrief: ContentBrief;
  /** Optional pre-approved ContentOutline (e.g. edited in Content Studio Step 3) */
  readonly outline?: ContentOutline;
  readonly additionalInstructions?: string;
  /** Opt-in WP6.1 external web research before outlining & writing */
  readonly enableResearch?: boolean;
  readonly researchQuery?: string;
  /** Opt-in WP6.3 evidence-grounded fact-check after writing */
  readonly enableFactCheck?: boolean;
  /** A second AI edits the draft before it is fact-checked */
  readonly enableEditorPass?: boolean;
  /** Opt-in WP6.4 deterministic AEO analysis after fact-check */
  readonly enableAEO?: boolean;
  /** Optional user-selected writer model override (validated against server allowlist) */
  readonly modelOverride?: string;
}

export interface OutlineGenerationInput {
  readonly outline: ContentOutline;
  readonly brief?: ContentBrief;
  readonly category?: string;
  readonly keywords?: string[];
  readonly additionalInstructions?: string;
  readonly researchReport?: ResearchReport;
  /** Opt-in WP6.3 evidence-grounded fact-check after writing */
  readonly enableFactCheck?: boolean;
  /** Opt-in WP6.4 deterministic AEO analysis after fact-check */
  readonly enableAEO?: boolean;
  /** Optional user-selected writer model override (validated against server allowlist) */
  readonly modelOverride?: string;
}

export interface ContentGenerationResult {
  readonly title: string;
  readonly slug: string;
  readonly description: string;
  readonly category: string;
  readonly tags: string[];
  readonly keywords: string[];
  /** Authoritative sanitized HTML (never overwritten by lossy Markdown) */
  readonly html: string;
  /** Auxiliary Markdown */
  readonly markdown: string;
  /** Structured blocks-v1 compatibility representation */
  readonly blocks: ArticleBlock[];
  readonly estimatedReadingTime: number;
  readonly imageSuggestions: ImageSuggestion[];
  readonly visualSuggestions: VisualSuggestion[];
  readonly outline?: ContentOutline;
  readonly plan?: PlannerOutline;
  readonly researchReport?: ResearchReport;
  readonly factCheckReport?: FactCheckReport;
  readonly aeoReport?: AEOReport;
  readonly reviewRequired?: boolean;
  readonly requestId: string;
  readonly published: false;
}

function formatResearchContextForWriter(report?: ResearchReport): string {
  return evidenceValidationService.formatGroundedResearchForWriter(report);
}

function deriveSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function deriveDescription(markdown: string, intro?: string): string {
  const source = intro && intro.trim() ? intro : markdown;
  return source
    .replace(/#{1,6}\s+/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/\n+/g, " ")
    .trim()
    .slice(0, 160);
}

export class ContentGenerationOrchestrator {
  private readonly plannerAgent: PlannerAgent;
  private readonly outlineAgent: OutlineAgent;
  private readonly researchAgent: ResearchAgent;
  private readonly writerAgent: WriterAgent;
  private readonly factCheckAgent: FactCheckAgent;
  private readonly aeoAgent: AEOOptimizerAgent;

  constructor(deps: {
    plannerAgent?: PlannerAgent;
    outlineAgent?: OutlineAgent;
    researchAgent?: ResearchAgent;
    writerAgent?: WriterAgent;
    factCheckAgent?: FactCheckAgent;
    aeoAgent?: AEOOptimizerAgent;
  } = {}) {
    this.plannerAgent = deps.plannerAgent ?? new PlannerAgent();
    this.outlineAgent = deps.outlineAgent ?? new OutlineAgent();
    this.researchAgent = deps.researchAgent ?? new ResearchAgent();
    this.writerAgent = deps.writerAgent ?? new WriterAgent();
    this.factCheckAgent = deps.factCheckAgent ?? new FactCheckAgent();
    this.aeoAgent = deps.aeoAgent ?? new AEOOptimizerAgent();
  }

  /**
   * Canonical topic-driven flow: PlannerAgent -> WriterAgent (HTML + Markdown + blocks-v1).
   */
  public async generateFromTopic(
    input: TopicGenerationInput,
    ctx: CanonicalExecutionContext
  ): Promise<ContentGenerationResult> {
    ctx.signal?.throwIfAborted();
    const agentOptions = toAgentOptions(ctx);

    const plannerInput: PlannerInput = {
      topic: input.topic,
      audience: input.audience ?? "developers",
      goal: input.goal ?? "educate",
      tone: input.tone ?? "informative",
      length: input.length ?? "medium",
      category: input.category ?? "general",
    };

    const plannerResult = await this.plannerAgent.execute(plannerInput, agentOptions);
    if (!plannerResult.success || !plannerResult.data) {
      throw new Error("ContentGenerationOrchestrator: Planner stage failed.");
    }
    const plan = plannerResult.data;

    ctx.signal?.throwIfAborted();

    const writerResult = await this.writerAgent.execute(
      {
        plan,
        additionalInstructions: input.additionalInstructions ?? "",
        includeBlocks: true,
        includeHtml: true,
      },
      agentOptions
    );
    if (!writerResult.success || !writerResult.data) {
      throw new Error("ContentGenerationOrchestrator: Writer stage failed.");
    }

    return this.buildResult({
      title: plan.title,
      category: input.category ?? "general",
      keywords: plan.keywords ?? [],
      writerData: writerResult.data,
      plan,
      requestId: ctx.requestId,
    });
  }

  /**
   * Canonical brief-driven flow: OutlineAgent -> WriterAgent (preserves intro,
   * sections, purpose, keyPoints, conclusion, FAQ, and targetAudience: string[]).
   */
  public async generateFromBrief(
    input: BriefGenerationInput,
    ctx: CanonicalExecutionContext
  ): Promise<ContentGenerationResult> {
    ctx.signal?.throwIfAborted();

    const outlineResult = await this.outlineAgent.execute(
      {
        idea: input.idea,
        contentBrief: input.contentBrief,
        language: ctx.locale,
      },
      ctx
    );
    if (!outlineResult.success || !outlineResult.data) {
      throw new Error("ContentGenerationOrchestrator: Outline stage failed.");
    }

    return this.generateFromOutline(
      {
        outline: outlineResult.data,
        brief: input.contentBrief,
        category: input.contentBrief.category || input.idea.category,
        keywords: input.idea.keywords,
        ...(input.additionalInstructions !== undefined && {
          additionalInstructions: input.additionalInstructions,
        }),
        ...(input.enableFactCheck !== undefined && { enableFactCheck: input.enableFactCheck }),
        ...(input.enableAEO !== undefined && { enableAEO: input.enableAEO }),
      },
      ctx
    );
  }

  /**
   * Canonical outline-driven flow: WriterAgent directly from approved ContentOutline.
   */
  public async generateFromOutline(
    input: OutlineGenerationInput,
    ctx: CanonicalExecutionContext
  ): Promise<ContentGenerationResult> {
    ctx.signal?.throwIfAborted();
    const agentOptions = toAgentOptions(ctx);

    const researchContext = formatResearchContextForWriter(input.researchReport);
    const mergedInstructions = [input.additionalInstructions ?? "", researchContext]
      .filter((s) => s.trim().length > 0)
      .join("\n\n");

    const writerResult = await this.writerAgent.execute(
      {
        outline: input.outline,
        ...(input.brief !== undefined && { brief: input.brief }),
        ...(input.researchReport !== undefined && { researchReport: input.researchReport }),
        additionalInstructions: mergedInstructions,
        includeBlocks: true,
        includeHtml: true,
      },
      agentOptions
    );
    if (!writerResult.success || !writerResult.data) {
      throw new Error("ContentGenerationOrchestrator: Writer stage failed.");
    }

    let factCheckReport: FactCheckReport | undefined;
    if (input.enableFactCheck) {
      ctx.signal?.throwIfAborted();
      const fcRes = await this.factCheckAgent.execute(
        {
          articleTitle: input.outline.title,
          articleContent: writerResult.data.markdown,
          ...(input.researchReport !== undefined && { researchReport: input.researchReport }),
          locale: ctx.locale,
        },
        ctx
      );
      factCheckReport = fcRes.data;
    }

    let aeoReport: AEOReport | undefined;
    if (input.enableAEO) {
      ctx.signal?.throwIfAborted();
      const aeoRes = await this.aeoAgent.execute(
        {
          title: input.outline.title,
          markdown: writerResult.data.markdown,
          locale: ctx.locale,
          outline: input.outline,
          ...(input.brief !== undefined && { brief: input.brief }),
          ...(input.researchReport !== undefined && { researchReport: input.researchReport }),
          ...(factCheckReport !== undefined && { factCheckReport }),
          metadata: {
            description: deriveDescription(writerResult.data.markdown, input.outline.introduction),
            keywords: input.keywords ?? [],
            source: "derived",
          },
        },
        ctx
      );
      aeoReport = aeoRes.data;
    }

    return this.buildResult({
      title: input.outline.title,
      category: input.category ?? input.brief?.category ?? "general",
      keywords: input.keywords ?? [],
      intro: input.outline.introduction,
      writerData: writerResult.data,
      outline: input.outline,
      ...(input.researchReport !== undefined && { researchReport: input.researchReport }),
      ...(factCheckReport !== undefined && { factCheckReport }),
      ...(aeoReport !== undefined && { aeoReport }),
      requestId: ctx.requestId,
    });
  }

  /**
   * Checkpoint-backed brief-to-draft workflow (`outline -> writing -> draft_ready`).
   * Restores any validated persisted checkpoint so completed Outline or Writer
   * stages are NEVER re-invoked after crash/restart. Never auto-publishes.
   */
  public async generateFromBriefWithCheckpoints(
    input: BriefGenerationInput,
    ctx: CanonicalExecutionContext,
    checkpointOpts: {
      lease: WorkerLease;
      restoredCheckpoint?: WorkflowCheckpointPayload | null;
      checkpointService?: WorkflowCheckpointService;
      attempts?: number;
      maxAttempts?: number;
    }
  ): Promise<ContentGenerationResult> {
    const svc = checkpointOpts.checkpointService ?? workflowCheckpointService;
    const lease = checkpointOpts.lease;
    const stagesState: WorkflowCheckpointPayload["stages"] = {
      ...(checkpointOpts.restoredCheckpoint?.stages ?? {}),
    };
    const meta: WorkflowCheckpointPayload["meta"] = {
      requestId: ctx.requestId,
      locale: ctx.locale,
      ...(ctx.featureId ? { featureId: ctx.featureId } : {}),
      ...(ctx.brandVoiceId ? { brandVoiceId: ctx.brandVoiceId } : {}),
      ...(ctx.articleId ? { articleId: ctx.articleId } : {}),
    };

    try {
      // Stage 0 (Opt-in WP6.1): Research (reuse persisted research checkpoint if already completed)
      let researchReport = stagesState.research;
      if (input.enableResearch && !researchReport) {
        ctx.signal?.throwIfAborted();
        const researchRes = await this.researchAgent.execute(
          {
            topic: input.idea.title,
            ...(input.researchQuery ? { query: input.researchQuery } : {}),
            audience: input.contentBrief.targetAudience.join(", "),
            locale: ctx.locale,
          },
          ctx
        );
        researchReport = researchRes.data;
        stagesState.research = researchReport;
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "research",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(
            lease.jobId,
            "research",
            input.researchQuery || input.idea.title
          ),
        });
      }

      // Stage 1: Outline (reuse persisted outline checkpoint, or use caller-approved outline if supplied)
      let outline = stagesState.outline;
      if (!outline) {
        ctx.signal?.throwIfAborted();
        if (input.outline) {
          outline = input.outline;
        } else {
          const outlineRes = await this.outlineAgent.execute(
            {
              idea: input.idea,
              contentBrief: input.contentBrief,
              language: ctx.locale,
            },
            ctx
          );
          if (!outlineRes.success || !outlineRes.data) {
            throw new Error("ContentGenerationOrchestrator: Outline stage failed.");
          }
          outline = outlineRes.data;
        }
        stagesState.outline = outline;
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "outline",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "outline", input.idea.id || input.idea.title),
        });
      }

      // Stage 2: Writing (reuse persisted writer checkpoint if already completed)
      let writerData = stagesState.writer as ExtendedWriterOutput | undefined;
      if (!writerData) {
        ctx.signal?.throwIfAborted();
        const researchContext = formatResearchContextForWriter(researchReport);
        const mergedInstructions = [input.additionalInstructions ?? "", researchContext]
          .filter((s) => s.trim().length > 0)
          .join("\n\n");
        const writerRes = await this.writerAgent.execute(
          {
            outline,
            brief: input.contentBrief,
            ...(researchReport !== undefined && { researchReport }),
            additionalInstructions: mergedInstructions,
            includeBlocks: true,
            includeHtml: true,
          },
          {
            ...toAgentOptions(ctx),
            ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
          }
        );
        if (!writerRes.success || !writerRes.data) {
          throw new Error("ContentGenerationOrchestrator: Writer stage failed.");
        }
        const saveWriter = async (data: ExtendedWriterOutput, keySeed: string) => {
          stagesState.writer = {
            ...(data.html !== undefined && { html: data.html }),
            markdown: data.markdown,
            wordCount: data.wordCount,
            estimatedReadingTime: data.estimatedReadingTime,
            ...(data.blocks !== undefined && { blocks: data.blocks as unknown as Array<Record<string, unknown>> }),
            ...(data.contentVersion !== undefined && { contentVersion: data.contentVersion }),
            visualSuggestions: data.visualSuggestions ?? [],
            ...(data.imageSuggestions !== undefined && { imageSuggestions: data.imageSuggestions }),
          };
          await svc.saveStageCheckpoint(lease, {
            workflowType: "content_generation",
            stage: "writing",
            stages: stagesState,
            meta,
            stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "writing", keySeed),
          });
        };
        writerData = writerRes.data;
        await saveWriter(writerData, outline.title);

        // Saved first, so a job that stops during the edit continues with the draft
        if (input.enableEditorPass) {
          ctx.signal?.throwIfAborted();
          const edit = await editArticle({
            markdown: writerData.markdown,
            title: outline.title,
            language: ctx.locale === "vi" ? "vi" : "en",
            authorInput: input.contentBrief.authorInput,
            fixedOpening: outline.opening,
            model: input.modelOverride,
            userId: ctx.userId,
            brandVoice: ctx.brandVoice,
            brandVoiceId: ctx.brandVoiceId,
            signal: ctx.signal,
          });
          if (edit.applied) {
            writerData = withMarkdown(writerData, edit.markdown);
            await saveWriter(writerData, `${outline.title}:edited`);
          }
        }
      }

      // Stage 3 (Opt-in WP6.3): Fact-Check (reuse persisted factCheck checkpoint if already completed)
      let factCheckReport = stagesState.factCheck;
      if (input.enableFactCheck && !factCheckReport) {
        ctx.signal?.throwIfAborted();
        const fcRes = await this.factCheckAgent.execute(
          {
            articleTitle: outline.title,
            articleContent: writerData.markdown,
            ...(researchReport !== undefined && { researchReport }),
            locale: ctx.locale,
          },
          ctx
        );
        factCheckReport = fcRes.data;
        stagesState.factCheck = factCheckReport;
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "fact_check",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "fact_check", outline.title),
        });
      }

      // Stage 4 (Opt-in WP6.4): AEO analysis (deterministic; reuse persisted checkpoint if completed)
      let aeoReport = stagesState.aeo;
      if (input.enableAEO && !aeoReport) {
        ctx.signal?.throwIfAborted();
        const aeoRes = await this.aeoAgent.execute(
          {
            title: outline.title,
            markdown: writerData.markdown,
            locale: ctx.locale,
            outline,
            brief: input.contentBrief,
            ...(researchReport !== undefined && { researchReport }),
            ...(factCheckReport !== undefined && { factCheckReport }),
            metadata: {
              description: deriveDescription(writerData.markdown, outline.introduction),
              keywords: input.idea.keywords ?? [],
              source: "derived",
            },
          },
          ctx
        );
        aeoReport = aeoRes.data;
        stagesState.aeo = aeoReport;
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "aeo",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "aeo", outline.title),
        });
      }

      // Never mark completed if cancellation occurred
      ctx.signal?.throwIfAborted();

      await svc.saveStageCheckpoint(lease, {
        workflowType: "content_generation",
        stage: "draft_ready",
        stages: stagesState,
        meta,
      });

      ctx.signal?.throwIfAborted();
      await svc.completeJob(lease);

      return this.buildResult({
        title: outline.title,
        category: input.contentBrief.category || input.idea.category || "general",
        keywords: input.idea.keywords ?? [],
        intro: outline.introduction,
        writerData,
        outline,
        ...(researchReport !== undefined && { researchReport }),
        ...(factCheckReport !== undefined && { factCheckReport }),
        ...(aeoReport !== undefined && { aeoReport }),
        requestId: ctx.requestId,
      });
    } catch (err) {
      if (ctx.signal?.aborted) {
        const abortCode = (ctx.signal.reason as any)?.code;
        if (abortCode === "INTERRUPTED_BY_SHUTDOWN") {
          await svc
            .releaseLeaseForShutdown(lease, "Workflow interrupted by graceful server shutdown")
            .catch(() => { });
        } else {
          await svc.cancelJob(lease.jobId, "Aborted during workflow execution").catch(() => { });
        }
        throw err;
      }
      if ((err as any)?.code !== "STALE_WORKER_LEASE") {
        await svc
          .failJob(lease, err, {
            attempts: checkpointOpts.attempts ?? 1,
            maxAttempts: checkpointOpts.maxAttempts ?? 3,
          })
          .catch(() => { });
      }
      throw err;
    }
  }

  /**
   * Checkpoint-backed topic-to-draft workflow (`planning -> writing -> draft_ready`).
   * Restores any validated persisted checkpoint so completed Planner or Writer
   * stages are NEVER re-invoked after crash/restart. Never auto-publishes.
   */
  public async generateFromTopicWithCheckpoints(
    input: TopicGenerationInput,
    ctx: CanonicalExecutionContext,
    checkpointOpts: {
      lease: WorkerLease;
      restoredCheckpoint?: WorkflowCheckpointPayload | null;
      checkpointService?: WorkflowCheckpointService;
      attempts?: number;
      maxAttempts?: number;
    }
  ): Promise<ContentGenerationResult> {
    const svc = checkpointOpts.checkpointService ?? workflowCheckpointService;
    const lease = checkpointOpts.lease;
    const stagesState: WorkflowCheckpointPayload["stages"] = {
      ...(checkpointOpts.restoredCheckpoint?.stages ?? {}),
    };
    const meta: WorkflowCheckpointPayload["meta"] = {
      requestId: ctx.requestId,
      locale: ctx.locale,
      ...(ctx.featureId ? { featureId: ctx.featureId } : {}),
      ...(ctx.brandVoiceId ? { brandVoiceId: ctx.brandVoiceId } : {}),
      ...(ctx.articleId ? { articleId: ctx.articleId } : {}),
    };
    const agentOptions = toAgentOptions(ctx);

    try {
      let plan = stagesState.plan;
      if (!plan) {
        ctx.signal?.throwIfAborted();
        const planRes = await this.plannerAgent.execute(
          {
            topic: input.topic,
            audience: input.audience ?? "developers",
            goal: input.goal ?? "educate",
            tone: input.tone ?? "informative",
            length: input.length ?? "medium",
            category: input.category ?? "general",
          },
          agentOptions
        );
        if (!planRes.success || !planRes.data) {
          throw new Error("ContentGenerationOrchestrator: Planner stage failed.");
        }
        plan = planRes.data;
        stagesState.plan = plan;
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "planning",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "planning", input.topic),
        });
      }

      let writerData = stagesState.writer as ExtendedWriterOutput | undefined;
      if (!writerData) {
        ctx.signal?.throwIfAborted();
        const writerRes = await this.writerAgent.execute(
          {
            plan,
            additionalInstructions: input.additionalInstructions ?? "",
            includeBlocks: true,
            includeHtml: true,
          },
          agentOptions
        );
        if (!writerRes.success || !writerRes.data) {
          throw new Error("ContentGenerationOrchestrator: Writer stage failed.");
        }
        writerData = writerRes.data;
        stagesState.writer = {
          ...(writerData.html !== undefined && { html: writerData.html }),
          markdown: writerData.markdown,
          wordCount: writerData.wordCount,
          estimatedReadingTime: writerData.estimatedReadingTime,
          ...(writerData.blocks !== undefined && { blocks: writerData.blocks as unknown as Array<Record<string, unknown>> }),
          ...(writerData.contentVersion !== undefined && { contentVersion: writerData.contentVersion }),
          visualSuggestions: writerData.visualSuggestions ?? [],
          ...(writerData.imageSuggestions !== undefined && { imageSuggestions: writerData.imageSuggestions }),
        };
        await svc.saveStageCheckpoint(lease, {
          workflowType: "content_generation",
          stage: "writing",
          stages: stagesState,
          meta,
          stageIdempotencyKey: computeStageIdempotencyKey(lease.jobId, "writing", plan.title),
        });
      }

      ctx.signal?.throwIfAborted();
      await svc.saveStageCheckpoint(lease, {
        workflowType: "content_generation",
        stage: "draft_ready",
        stages: stagesState,
        meta,
      });

      ctx.signal?.throwIfAborted();
      await svc.completeJob(lease);

      return this.buildResult({
        title: plan.title,
        category: input.category ?? "general",
        keywords: plan.keywords ?? [],
        writerData,
        plan,
        requestId: ctx.requestId,
      });
    } catch (err) {
      if (ctx.signal?.aborted) {
        const abortCode = (ctx.signal.reason as any)?.code;
        if (abortCode === "INTERRUPTED_BY_SHUTDOWN") {
          await svc
            .releaseLeaseForShutdown(lease, "Workflow interrupted by graceful server shutdown")
            .catch(() => { });
        } else {
          await svc.cancelJob(lease.jobId, "Aborted during workflow execution").catch(() => { });
        }
        throw err;
      }
      if ((err as any)?.code !== "STALE_WORKER_LEASE") {
        await svc
          .failJob(lease, err, {
            attempts: checkpointOpts.attempts ?? 1,
            maxAttempts: checkpointOpts.maxAttempts ?? 3,
          })
          .catch(() => { });
      }
      throw err;
    }
  }

  private buildResult(params: {
    title: string;
    category: string;
    keywords: string[];
    intro?: string;
    writerData: ExtendedWriterOutput;
    outline?: ContentOutline;
    plan?: PlannerOutline;
    researchReport?: ResearchReport;
    factCheckReport?: FactCheckReport;
    aeoReport?: AEOReport;
    requestId: string;
  }): ContentGenerationResult {
    const { writerData } = params;
    const markdown = writerData.markdown;
    const estimatedReadingTime =
      writerData.estimatedReadingTime ?? Math.max(1, Math.ceil(markdown.split(/\s+/).length / 225));

    return {
      title: params.title,
      slug: deriveSlug(params.title),
      description: deriveDescription(markdown, params.intro),
      category: params.category,
      tags: params.keywords.slice(0, 8),
      keywords: params.keywords,
      html: writerData.html ?? "",
      markdown,
      blocks: writerData.blocks ?? [],
      estimatedReadingTime,
      imageSuggestions: writerData.imageSuggestions ?? [],
      visualSuggestions: writerData.visualSuggestions ?? [],
      ...(params.outline !== undefined && { outline: params.outline }),
      ...(params.plan !== undefined && { plan: params.plan }),
      ...(params.researchReport !== undefined && { researchReport: params.researchReport }),
      ...(params.factCheckReport !== undefined && {
        factCheckReport: params.factCheckReport,
        reviewRequired: params.factCheckReport.reviewRequired,
      }),
      ...(params.aeoReport !== undefined && { aeoReport: params.aeoReport }),
      requestId: params.requestId,
      published: false,
    };
  }
}

export const contentGenerationOrchestrator = new ContentGenerationOrchestrator();
