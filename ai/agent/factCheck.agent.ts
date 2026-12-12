// =============================================================================
//  CANONICAL FACT-CHECK AGENT (Sprint 4 WP6.3)
//  ai/agent/factCheck.agent.ts
//
//  Workflow:
//    1. Validate input (`articleContent`, optional `researchReport`, `maxClaims`)
//    2. Build bounded, prompt-injection-neutralized evidence payload from
//       existing WP6.2 `ResearchReport` (NEVER triggers new web searches)
//    3. Call `aiExecutionFacade.execute()` with `PromptRegistry` (`fact-check.v1.md`),
//       inheriting retry policy, per-user rate limiting, concurrency limits,
//       and AbortSignal cancellation
//    4. Fail safely on malformed LLM output (never silently returning "verified")
//    5. Deterministically validate claims, exclude non-factual text, assign
//       stable `clm_1..clm_N` IDs, strip fabricated `sourceIds`, enforce usable
//       retrieved evidence, and return structured `FactCheckReport` without
//       mutating the original article
// =============================================================================

import { randomUUID } from "crypto";
import { z } from "zod";
import { aiExecutionFacade } from "../execution";
import {
  MAX_FACT_CHECK_CLAIMS,
  hasUsableEvidenceContent,
  sanitizeUntrustedSnippetForPrompt,
  factCheckValidationService,
  type ResearchReport,
  type FactCheckReport,
} from "../research";
import {
  createExecutionContext,
  type CanonicalExecutionContext,
} from "./canonical";
import type { AgentOptions, AgentResult } from "./types";

export const MAX_FACT_CHECK_ARTICLE_CHARS = 30_000;

export const FactCheckInputSchema = z.object({
  articleContent: z.string().trim().min(1, "articleContent is required").max(120_000),
  articleTitle: z.string().trim().max(300).optional(),
  researchReport: z.any().optional(),
  locale: z.enum(["en", "vi"]).optional(),
  maxClaims: z.number().int().min(1).max(MAX_FACT_CHECK_CLAIMS).optional(),
});

export interface FactCheckInput {
  readonly articleContent: string;
  readonly articleTitle?: string;
  readonly researchReport?: ResearchReport;
  readonly locale?: "en" | "vi";
  readonly maxClaims?: number;
}

const RawFactCheckOutputSchema = z.object({
  claims: z.array(
    z.object({
      claimId: z.string().optional(),
      claimText: z.string(),
      category: z.string().optional(),
      classification: z.string().optional(),
      sourceIds: z.array(z.string()).default([]),
      evidenceExplanation: z.string().default(""),
      uncertaintyNote: z.string().default(""),
      sectionHeading: z.string().optional(),
      contextExcerpt: z.string().optional(),
      revisionSuggestion: z.string().optional(),
      isFactual: z.boolean().optional(),
    })
  ),
});

export class FactCheckError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "FactCheckError";
    this.code = code;
    this.status = status;
  }
}

function buildUntrustedEvidencePayload(researchReport?: ResearchReport): {
  sources: Array<{
    sourceId: string;
    title: string;
    publisher: string;
    publishedAt: string | null;
    retrievalStatus: string;
    hasUsableEvidence: boolean;
    excerpt: string;
  }>;
  findings: Array<{
    findingId: string;
    statement: string;
    classification: string;
    sourceIds: string[];
    evidenceSnippet: string;
    conflictExplanation: string | null;
  }>;
} {
  if (!researchReport) {
    return { sources: [], findings: [] };
  }

  const sources = (researchReport.sources || []).map((s) => ({
    sourceId: s.sourceId,
    title: sanitizeUntrustedSnippetForPrompt(s.title, 160),
    publisher: sanitizeUntrustedSnippetForPrompt(s.publisher, 100),
    publishedAt: s.publishedAt ?? null,
    retrievalStatus: s.retrievalStatus,
    hasUsableEvidence: hasUsableEvidenceContent(s),
    excerpt: hasUsableEvidenceContent(s)
      ? sanitizeUntrustedSnippetForPrompt(s.extractedContent || s.snippet || "", 1600)
      : "",
  }));

  const findings = (researchReport.findings || []).slice(0, 20).map((f) => ({
    findingId: f.findingId,
    statement: sanitizeUntrustedSnippetForPrompt(f.statement, 400),
    classification: f.classification,
    sourceIds: f.sourceIds,
    evidenceSnippet: f.evidenceSnippet ? sanitizeUntrustedSnippetForPrompt(f.evidenceSnippet, 300) : "",
    conflictExplanation: f.conflictExplanation
      ? sanitizeUntrustedSnippetForPrompt(f.conflictExplanation, 300)
      : null,
  }));

  return { sources, findings };
}

export class FactCheckAgent {
  public readonly name = "FactCheckAgent";

  public async execute(
    input: FactCheckInput,
    optionsOrContext: AgentOptions | CanonicalExecutionContext = {}
  ): Promise<AgentResult<FactCheckReport>> {
    const startTime = Date.now();
    const parsedInput = FactCheckInputSchema.safeParse(input);
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      throw new FactCheckError(
        "VALIDATION_ERROR",
        `Invalid fact-check input (${issue?.path?.join(".") || "input"}): ${issue?.message || "invalid"}`,
        400
      );
    }

    const validated = parsedInput.data;
    const isCanonicalCtx =
      "requestId" in optionsOrContext &&
      "locale" in optionsOrContext &&
      !("context" in optionsOrContext);

    const execCtx: CanonicalExecutionContext = isCanonicalCtx
      ? (optionsOrContext as CanonicalExecutionContext)
      : createExecutionContext({
          verifiedUserId:
            (optionsOrContext as AgentOptions).userId ||
            ((optionsOrContext as AgentOptions).context as any)?.userId,
          articleId:
            (optionsOrContext as AgentOptions).articleId ||
            ((optionsOrContext as AgentOptions).context as any)?.articleId,
          locale: validated.locale || ((optionsOrContext as AgentOptions).context as any)?.language,
          requestId: (optionsOrContext as AgentOptions).requestId,
          featureId: (optionsOrContext as AgentOptions).featureId || "fact_check",
          workflowId: (optionsOrContext as AgentOptions).workflowId,
          signal: (optionsOrContext as AgentOptions).signal,
        });

    execCtx.signal?.throwIfAborted();

    const maxClaims = validated.maxClaims ?? 20;
    const boundedArticle = validated.articleContent.slice(0, MAX_FACT_CHECK_ARTICLE_CHARS);
    const researchReport = input.researchReport;
    const evidencePayload = buildUntrustedEvidencePayload(researchReport);

    const facadeResult = await aiExecutionFacade.execute<z.infer<typeof RawFactCheckOutputSchema>>({
      scope: "editor",
      featureId: execCtx.featureId || "fact_check",
      promptName: "fact-check",
      promptVersion: "v1",
      input: {
        articleTitle: validated.articleTitle || "Untitled Article",
        language: execCtx.locale === "vi" ? "Vietnamese" : "English",
        maxClaims: String(maxClaims),
        articleContent: boundedArticle,
        evidenceJson: JSON.stringify(evidencePayload, null, 2),
      },
      context: { language: execCtx.locale },
      responseFormat: "json",
      defaultModel: "fast",
      schema: RawFactCheckOutputSchema,
      ...(execCtx.userId ? { userId: execCtx.userId } : {}),
      ...(execCtx.signal ? { signal: execCtx.signal } : {}),
    });

    if (!facadeResult.success || !facadeResult.data) {
      throw (
        facadeResult.error ||
        new FactCheckError("FACT_CHECK_EXECUTION_FAILED", "FactCheckAgent execution failed.", 502)
      );
    }

    const parsedOutput = RawFactCheckOutputSchema.safeParse(facadeResult.data);
    if (!parsedOutput.success) {
      throw new FactCheckError(
        "FACT_CHECK_OUTPUT_INVALID",
        `FactCheckAgent received malformed LLM output: ${parsedOutput.error.issues[0]?.message || "invalid schema"}`,
        502
      );
    }

    const factCheckId = `fc_${randomUUID().slice(0, 12)}`;
    const extraWarnings: string[] = [];
    if (validated.articleContent.length > MAX_FACT_CHECK_ARTICLE_CHARS) {
      extraWarnings.push(
        `Article content exceeded ${MAX_FACT_CHECK_ARTICLE_CHARS} chars and was truncated for bounded fact-checking.`
      );
    }
    if (!researchReport || researchReport.sources.length === 0) {
      extraWarnings.push(
        "No retrieved ResearchReport sources were supplied; factual claims cannot be marked supported without additional research."
      );
    }

    const report = factCheckValidationService.buildValidatedReport({
      factCheckId,
      rawClaims: parsedOutput.data.claims,
      ...(researchReport !== undefined && { researchReport }),
      maxClaims,
      extraWarnings,
    });

    return {
      success: true,
      data: report,
      ...(facadeResult.tokenUsage !== undefined && { tokenUsage: facadeResult.tokenUsage }),
      executionTimeMs: Date.now() - startTime,
      estimatedCost: facadeResult.estimatedCost ?? 0,
      promptName: "fact-check",
      promptVersion: "v1",
      requestId: execCtx.requestId,
    };
  }
}

export const factCheckAgent = new FactCheckAgent();
