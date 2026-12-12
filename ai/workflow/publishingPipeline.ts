// =============================================================================
//  CANONICAL PUBLISHING PIPELINE (Sprint 3 WP5.1C)
//  ai/workflow/publishingPipeline.ts
//
//  Single canonical publishing preparation boundary unifying:
//    - Preflight publishing checks (PublishingEngine)
//    - Smart Publish metadata auto-fill (SmartPublishWorkflow)
//    - Draft-from-topic preparation (ContentGenerationOrchestrator)
//
//  Critical Safety Invariants:
//  - ALWAYS non-publishing: never transitions `post.published` to `true`.
//  - Human approval via explicit authorized endpoint (`POST /post/public`)
//    remains mandatory.
//  - Uses per-invocation `CanonicalExecutionContext` (verified userId,
//    articleId, locale, requestId, featureId, explicit BrandVoice, AbortSignal).
//  - Zero duplicate Planner/Writer LLM calls; zero fabricated fallbacks.
// =============================================================================

import {
  PublishingEngine,
  publishingEngine,
} from "./publishingEngine";
import type { PublishTaskResult } from "./publishTask.registry";
import {
  SmartPublishWorkflow,
  smartPublishWorkflow,
} from "./smartPublish.workflow";
import type { SmartPublishResult } from "./smartPublish.schema";
import {
  ContentGenerationOrchestrator,
  contentGenerationOrchestrator,
  type TopicGenerationInput,
  type ContentGenerationResult,
} from "./contentGeneration.orchestrator";
import {
  buildCanonicalPublisherOutput,
  toAgentOptions,
  type CanonicalExecutionContext,
  type CanonicalPublisherOutput,
} from "../agent/canonical";
import type { AgentOptions } from "../agent/types";

export interface CanonicalSmartFillResult extends SmartPublishResult {
  readonly published: false;
  readonly requiresHumanApproval: true;
  readonly requestId: string;
}

export class CanonicalPublishingPipeline {
  private readonly engine: PublishingEngine;
  private readonly smartPublish: SmartPublishWorkflow;
  private readonly contentOrchestrator: ContentGenerationOrchestrator;

  constructor(deps: {
    engine?: PublishingEngine;
    smartPublish?: SmartPublishWorkflow;
    contentOrchestrator?: ContentGenerationOrchestrator;
  } = {}) {
    this.engine = deps.engine ?? publishingEngine;
    this.smartPublish = deps.smartPublish ?? smartPublishWorkflow;
    this.contentOrchestrator = deps.contentOrchestrator ?? contentGenerationOrchestrator;
  }

  /**
   * Executes a single preflight publishing task on an existing draft.
   * Never modifies `post.published`.
   */
  public async runPreflightTask(
    taskId: string,
    post: any,
    ctx: CanonicalExecutionContext,
    optionOverrides: Omit<AgentOptions, "userId" | "brandVoice" | "brandVoiceId" | "signal"> = {}
  ): Promise<PublishTaskResult> {
    ctx.signal?.throwIfAborted();
    if (!ctx.userId) {
      const err = new Error("Authentication required for publishing preflight tasks.") as Error & { status: number };
      err.status = 401;
      throw err;
    }

    const postId = ctx.articleId || (post?._id ? String(post._id) : "");
    const agentOpts = toAgentOptions(ctx, optionOverrides);

    return await this.engine.executeTask(
      taskId,
      post,
      {
        postId,
        userId: ctx.userId,
        ...(ctx.signal !== undefined && { signal: ctx.signal }),
      },
      agentOpts
    );
  }

  /**
   * Executes all registered preflight checks and returns a canonical
   * non-publishing `CanonicalPublisherOutput` (`published: false`,
   * `requiresHumanApproval: true`).
   */
  public async runPreflightChecklist(
    post: any,
    ctx: CanonicalExecutionContext,
    optionOverrides: Omit<AgentOptions, "userId" | "brandVoice" | "brandVoiceId" | "signal"> = {}
  ): Promise<CanonicalPublisherOutput> {
    ctx.signal?.throwIfAborted();
    if (!ctx.userId) {
      const err = new Error("Authentication required for publishing preflight checklist.") as Error & { status: number };
      err.status = 401;
      throw err;
    }

    const postId = ctx.articleId || (post?._id ? String(post._id) : "");
    const agentOpts = toAgentOptions(ctx, optionOverrides);

    const { isReady, results } = await this.engine.executeAll(
      post,
      {
        postId,
        userId: ctx.userId,
        ...(ctx.signal !== undefined && { signal: ctx.signal }),
      },
      agentOpts
    );

    const warnings: string[] = [];
    const missingFields: string[] = [];
    for (const check of Object.values(results)) {
      if (!check.success) {
        if (check.severity === "error") {
          missingFields.push(check.message || check.taskId);
        } else {
          warnings.push(check.message || check.taskId);
        }
      }
    }

    return buildCanonicalPublisherOutput({
      isReady,
      checks: results,
      warnings,
      missingFields,
    });
  }

  /**
   * Executes Smart Publish metadata auto-fill (description, tags, category,
   * slug, readTime, coverImage, SEO validation) with full CanonicalExecutionContext.
   * Never modifies `post.published`.
   */
  public async runSmartFill(
    post: { _id?: any; title?: string; content?: string; text?: string },
    ctx: CanonicalExecutionContext
  ): Promise<CanonicalSmartFillResult> {
    ctx.signal?.throwIfAborted();
    if (!ctx.userId) {
      const err = new Error("Authentication required for Smart Publish.") as Error & { status: number };
      err.status = 401;
      throw err;
    }

    const content = post.content || post.text || "";
    const title = post.title || "Untitled";
    if (!content.trim()) {
      const err = new Error("Article has no content. Write content before using Smart Fill.") as Error & { status: number };
      err.status = 400;
      throw err;
    }

    const result = await this.smartPublish.execute({
      title,
      content,
      userId: ctx.userId,
      ...(ctx.articleId !== undefined && { articleId: ctx.articleId }),
      locale: ctx.locale,
      ...(ctx.brandVoice !== undefined && { brandVoice: ctx.brandVoice }),
      ...(ctx.brandVoiceId !== undefined && { brandVoiceId: ctx.brandVoiceId }),
      requestId: ctx.requestId,
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
    });

    return {
      ...result,
      published: false,
      requiresHumanApproval: true,
      requestId: ctx.requestId,
    };
  }

  /**
   * Prepares an unpublished draft from a topic using the canonical
   * ContentGenerationOrchestrator (zero duplicate Planner/Writer calls).
   * Always returns `published: false`.
   */
  public async prepareDraftFromTopic(
    input: TopicGenerationInput,
    ctx: CanonicalExecutionContext
  ): Promise<ContentGenerationResult & { readonly requiresHumanApproval: true }> {
    const generated = await this.contentOrchestrator.generateFromTopic(input, ctx);
    return {
      ...generated,
      published: false,
      requiresHumanApproval: true,
    };
  }
}

export const canonicalPublishingPipeline = new CanonicalPublishingPipeline();
