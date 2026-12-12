// =============================================================================
//  CANONICAL AEO OPTIMIZER AGENT (Sprint 4 WP6.4)
//  ai/agent/aeoOptimizer.agent.ts
//
//  Deterministic answer-engine-optimization analysis. Performs NO provider
//  call, NO web request and NO article mutation. It therefore consumes no
//  rate-limit/concurrency budget and has no prompt-injection surface: article
//  and evidence text are only pattern-matched, never interpolated into a prompt.
// =============================================================================

import { randomUUID } from "crypto";
import { z } from "zod";
import { aeoAnalyzerService, type AEOAnalysisInput, type AEOReport } from "../research";
import type { ResearchReport, FactCheckReport } from "../research";
import { createExecutionContext, type CanonicalExecutionContext } from "./canonical";
import type { AgentOptions, AgentResult } from "./types";

export const AEOInputSchema = z.object({
  markdown: z.string().trim().min(1, "markdown is required").max(200_000),
  title: z.string().trim().min(1, "title is required").max(300),
  locale: z.enum(["en", "vi"]).optional(),
});

export interface AEOInput {
  readonly markdown: string;
  readonly title: string;
  readonly locale?: "en" | "vi";
  readonly brief?: AEOAnalysisInput["brief"];
  readonly outline?: AEOAnalysisInput["outline"];
  readonly researchReport?: ResearchReport;
  readonly factCheckReport?: FactCheckReport;
  readonly metadata?: AEOAnalysisInput["metadata"];
}

export class AEOError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AEOError";
    this.code = code;
    this.status = status;
  }
}

export class AEOOptimizerAgent {
  public readonly name = "AEOOptimizerAgent";

  public async execute(
    input: AEOInput,
    optionsOrContext: AgentOptions | CanonicalExecutionContext = {}
  ): Promise<AgentResult<AEOReport>> {
    const start = Date.now();
    const parsed = AEOInputSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AEOError("VALIDATION_ERROR", `Invalid AEO input (${issue?.path?.join(".") || "input"}): ${issue?.message || "invalid"}`);
    }

    const isCanonicalCtx =
      "requestId" in optionsOrContext && "locale" in optionsOrContext && !("context" in optionsOrContext);
    const ctx: CanonicalExecutionContext = isCanonicalCtx
      ? (optionsOrContext as CanonicalExecutionContext)
      : createExecutionContext({
          verifiedUserId: (optionsOrContext as AgentOptions).userId || ((optionsOrContext as AgentOptions).context as any)?.userId,
          articleId: (optionsOrContext as AgentOptions).articleId || ((optionsOrContext as AgentOptions).context as any)?.articleId,
          locale: parsed.data.locale || ((optionsOrContext as AgentOptions).context as any)?.language,
          requestId: (optionsOrContext as AgentOptions).requestId,
          featureId: (optionsOrContext as AgentOptions).featureId || "aeo_optimizer",
          workflowId: (optionsOrContext as AgentOptions).workflowId,
          signal: (optionsOrContext as AgentOptions).signal,
        });

    ctx.signal?.throwIfAborted();

    const report = aeoAnalyzerService.analyze({
      aeoId: `aeo_${randomUUID().slice(0, 12)}`,
      markdown: parsed.data.markdown,
      title: parsed.data.title,
      ...(input.brief !== undefined && { brief: input.brief }),
      ...(input.outline !== undefined && { outline: input.outline }),
      ...(input.researchReport !== undefined && { researchReport: input.researchReport }),
      ...(input.factCheckReport !== undefined && { factCheckReport: input.factCheckReport }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
    });

    ctx.signal?.throwIfAborted();

    return {
      success: true,
      data: report,
      executionTimeMs: Date.now() - start,
      estimatedCost: 0,
      promptName: "aeo-heuristic",
      promptVersion: "v1",
      requestId: ctx.requestId,
    };
  }
}

export const aeoOptimizerAgent = new AEOOptimizerAgent();
