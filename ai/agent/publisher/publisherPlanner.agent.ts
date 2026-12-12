// =============================================================================
//  PUBLISHER PLANNER AGENT — COMPATIBILITY ADAPTER (Sprint 3 WP5.1B)
//  ai/agent/publisher/publisherPlanner.agent.ts
//
//  @deprecated Compatibility adapter for PublisherOrchestrator.
//  Delegates planning execution to the single canonical `PlannerAgent` instead
//  of running a duplicate independent `publisher-planner` LLM call, then maps
//  `PlannerOutline` into `PublisherPlan` without losing fields.
//  Retirement target: WP5.1C (when PublisherOrchestrator is consolidated).
// =============================================================================

import { PlannerAgent } from "../planner.agent";
import { PublisherPlannerSchema, type PublisherPlan } from "./publisherPlanner.schema";
import type { AgentOptions, AgentResult } from "../types";

export interface PublisherPlannerInput extends Record<string, any> {
  readonly topic: string;
  readonly audience: string;
  readonly goal?: string;
  readonly tone?: string;
  readonly length?: string;
  readonly category?: string;
  readonly searchIntent?: "informational" | "navigational" | "transactional";
}

/**
 * @deprecated Thin compatibility adapter delegating to canonical `PlannerAgent`.
 * Retained for `PublisherOrchestrator` until WP5.1C.
 */
export class PublisherPlannerAgent {
  public readonly name = "PublisherPlannerAgent";
  private readonly canonicalPlanner: PlannerAgent;

  constructor(canonicalPlanner?: PlannerAgent) {
    this.canonicalPlanner = canonicalPlanner ?? new PlannerAgent();
  }

  public async execute(
    input: PublisherPlannerInput,
    options: AgentOptions = {}
  ): Promise<AgentResult<PublisherPlan>> {
    const plannerResult = await this.canonicalPlanner.execute(
      {
        topic: input.topic,
        audience: input.audience || "developers",
        goal: input.goal || "educate",
        tone: input.tone || "informative",
        length: input.length || "medium",
        category: input.category || "general",
      },
      options
    );

    const plan = plannerResult.data;
    const mapped: PublisherPlan = PublisherPlannerSchema.parse({
      title: plan.title,
      keywords: plan.keywords,
      searchIntent: input.searchIntent || "informational",
      difficulty: plan.difficulty,
      estimatedReadingTime: plan.estimatedReadingTime,
      outline: plan.outline.map((item) => ({
        title: item.title,
        description: item.description,
        level: item.level === 3 ? (3 as const) : (2 as const),
      })),
    });

    return {
      success: true,
      data: mapped,
      ...(plannerResult.tokenUsage !== undefined && { tokenUsage: plannerResult.tokenUsage }),
      executionTimeMs: plannerResult.executionTimeMs,
      estimatedCost: plannerResult.estimatedCost,
      ...(plannerResult.promptName !== undefined && { promptName: plannerResult.promptName }),
      ...(plannerResult.promptVersion !== undefined && { promptVersion: plannerResult.promptVersion }),
      ...(plannerResult.requestId !== undefined && { requestId: plannerResult.requestId }),
    };
  }
}
