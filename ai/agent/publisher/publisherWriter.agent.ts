// =============================================================================
//  PUBLISHER WRITER AGENT — COMPATIBILITY ADAPTER (Sprint 3 WP5.1B)
//  ai/agent/publisher/publisherWriter.agent.ts
//
//  @deprecated Thin compatibility adapter for PublisherOrchestrator.
//  Delegates article generation to the single canonical `WriterAgent` instead of
//  running a duplicate independent `publisher-writer` LLM call, preserving the
//  `PublisherWriterOutput` contract (`blocks`, `wordCount`, `rawMarkdown`,
//  `contentVersion: "blocks-v1"`).
//  Retirement target: WP5.1C (when PublisherOrchestrator is consolidated).
// =============================================================================

import { WriterAgent } from "../writer.agent";
import type { PublisherPlan } from "./publisherPlanner.schema";
import { ContentStructureService, type ArticleBlock } from "../../content/contentStructure.service";
import type { AgentOptions, AgentResult } from "../types";

export interface PublisherWriterInput extends Record<string, any> {
  readonly plan: PublisherPlan;
  readonly additionalInstructions?: string | undefined;
}

export interface PublisherWriterOutput {
  readonly blocks: ArticleBlock[];
  readonly wordCount: number;
  readonly rawMarkdown: string;
  readonly contentVersion: "blocks-v1";
}

/**
 * @deprecated Thin compatibility adapter delegating to canonical `WriterAgent`.
 * Retained for `PublisherOrchestrator` until WP5.1C.
 */
export class PublisherWriterAgent {
  public readonly name = "PublisherWriterAgent";
  private readonly canonicalWriter: WriterAgent;

  constructor(canonicalWriter?: WriterAgent) {
    this.canonicalWriter = canonicalWriter ?? new WriterAgent();
  }

  public async execute(
    input: PublisherWriterInput,
    options: AgentOptions = {}
  ): Promise<AgentResult<PublisherWriterOutput>> {
    const result = await this.canonicalWriter.execute(
      {
        plan: {
          title: input.plan.title,
          difficulty: input.plan.difficulty || "intermediate",
          estimatedReadingTime: input.plan.estimatedReadingTime || 5,
          keywords: input.plan.keywords || [],
          outline: (input.plan.outline || []).map((item) => ({
            title: item.title,
            description: item.description,
            level: item.level,
          })),
        },
        additionalInstructions: input.additionalInstructions || "",
        includeBlocks: true,
      },
      options
    );

    const rawMarkdown = result.data.markdown || "";
    const blocks: ArticleBlock[] =
      result.data.blocks ??
      (ContentStructureService.buildArticleStructure({ markdown: rawMarkdown }).blocks as ArticleBlock[]);
    const wordCount = result.data.wordCount || rawMarkdown.split(/\s+/).filter(Boolean).length;

    const output: PublisherWriterOutput = {
      blocks,
      wordCount,
      rawMarkdown,
      contentVersion: "blocks-v1",
    };

    return {
      success: true,
      data: output,
      ...(result.tokenUsage !== undefined && { tokenUsage: result.tokenUsage }),
      executionTimeMs: result.executionTimeMs,
      estimatedCost: result.estimatedCost,
      ...(result.promptName !== undefined && { promptName: result.promptName }),
      ...(result.promptVersion !== undefined && { promptVersion: result.promptVersion }),
      ...(result.requestId !== undefined && { requestId: result.requestId }),
    };
  }
}
