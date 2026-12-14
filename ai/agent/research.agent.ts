// =============================================================================
//  CANONICAL RESEARCH AGENT (Sprint 4 WP6.1)
//  ai/agent/research.agent.ts
//
//  Workflow:
//    1. Validate input
//    2. Build search query
//    3. Call WebSearchProvider (never fabricates results if unavailable)
//    4. Normalize & deduplicate URLs
//    5. Fetch eligible pages via SSRF-hardened SafeWebFetcher
//    6. Assign deterministic `sourceId`s (`src_1..src_N`) in application code
//    7. Synthesize findings via ExecutionFacade + PromptRegistry (`research.v1.md`)
//       treating webpage text strictly as delimited untrusted data
//    8. Validate provenance (`sanitizeAndValidateFindings`) & size (`validateResearchReport`)
// =============================================================================

import { randomUUID } from "crypto";
import { z } from "zod";
import { aiExecutionFacade } from "../execution";
import {
  SafeWebFetcher,
  safeWebFetcher,
  webSearchProviderRegistry,
  WebSearchError,
  normalizeSearchResults,
  RESEARCH_REPORT_SCHEMA_VERSION,
  MAX_RESEARCH_SOURCES,
  MAX_SOURCE_EXCERPT_LEN,
  evidenceValidationService,
  validateResearchReport,
  type WebSearchProvider,
  type ResearchSource,
  type ResearchReport,
  type ResearchReportStatus,
} from "../research";
import {
  createExecutionContext,
  type CanonicalExecutionContext,
} from "./canonical";
import type { AgentOptions, AgentResult } from "./types";

export const ResearchInputSchema = z.object({
  topic: z.string().trim().min(1, "topic is required").max(500),
  query: z.string().trim().max(400).optional(),
  audience: z.string().trim().max(300).optional(),
  locale: z.enum(["en", "vi"]).optional(),
  maxSources: z.number().int().min(1).max(MAX_RESEARCH_SOURCES).optional(),
});
export type ResearchInput = z.infer<typeof ResearchInputSchema>;

const RawResearchSynthesisSchema = z.object({
  findings: z
    .array(
      z.object({
        statement: z.string(),
        sourceIds: z.array(z.string()).default([]),
        evidenceSummary: z.string().default(""),
        classification: z.enum(["supported", "inferred", "unverified", "conflicting"]).default("unverified"),
        evidenceSnippet: z.string().optional(),
        uncertaintyNote: z.string().optional(),
        conflictExplanation: z.string().optional(),
      })
    )
    .default([]),
  limitations: z.array(z.string()).default([]),
});

export class ResearchAgent {
  public readonly name = "ResearchAgent";
  private readonly explicitSearchProvider: WebSearchProvider | undefined;
  private readonly fetcher: SafeWebFetcher;

  constructor(deps: {
    searchProvider?: WebSearchProvider;
    fetcher?: SafeWebFetcher;
  } = {}) {
    this.explicitSearchProvider = deps.searchProvider;
    this.fetcher = deps.fetcher ?? safeWebFetcher;
  }

  private getSearchProvider(): WebSearchProvider {
    return this.explicitSearchProvider ?? webSearchProviderRegistry.getDefault();
  }

  public async execute(
    input: ResearchInput,
    optionsOrContext: AgentOptions | CanonicalExecutionContext = {}
  ): Promise<AgentResult<ResearchReport>> {
    const startTime = Date.now();
    const parsedInput = ResearchInputSchema.safeParse(input);
    if (!parsedInput.success) {
      const issue = parsedInput.error.issues[0];
      const err = new Error(
        `Invalid research input (${issue?.path?.join(".") || "input"}): ${issue?.message || "invalid"}`
      ) as Error & { status: number; code: string };
      err.status = 400;
      err.code = "VALIDATION_ERROR";
      throw err;
    }

    const validated = parsedInput.data;
    const isCanonicalCtx =
      "requestId" in optionsOrContext &&
      "locale" in optionsOrContext &&
      !("context" in optionsOrContext);

    const execCtx: CanonicalExecutionContext = isCanonicalCtx
      ? (optionsOrContext as CanonicalExecutionContext)
      : createExecutionContext({
          verifiedUserId: (optionsOrContext as AgentOptions).userId || ((optionsOrContext as AgentOptions).context as any)?.userId,
          articleId: (optionsOrContext as AgentOptions).articleId || ((optionsOrContext as AgentOptions).context as any)?.articleId,
          locale: validated.locale || ((optionsOrContext as AgentOptions).context as any)?.language,
          requestId: (optionsOrContext as AgentOptions).requestId,
          featureId: (optionsOrContext as AgentOptions).featureId || "research_synthesis",
          workflowId: (optionsOrContext as AgentOptions).workflowId,
          signal: (optionsOrContext as AgentOptions).signal,
        });

    execCtx.signal?.throwIfAborted();

    const researchId = `res_${randomUUID().slice(0, 12)}`;
    const query = (validated.query || validated.topic).trim().slice(0, 400);
    const maxSources = validated.maxSources ?? 5;
    const limitations: string[] = [];

    // 1. Search external provider (never fabricate results on unavailability)
    let searchResponse;
    try {
      searchResponse = await this.getSearchProvider().search({
        query,
        maxResults: maxSources,
        locale: execCtx.locale,
        ...(execCtx.signal !== undefined && { signal: execCtx.signal }),
      });
    } catch (err: any) {
      if (execCtx.signal?.aborted || err?.code === "CANCELLED") {
        throw err;
      }
      if (err instanceof WebSearchError && err.code === "PROVIDER_UNAVAILABLE") {
        const nowIso = new Date().toISOString();
        const report = validateResearchReport({
          schemaVersion: RESEARCH_REPORT_SCHEMA_VERSION,
          researchId,
          query,
          topic: validated.topic,
          locale: execCtx.locale,
          generatedAt: nowIso,
          retrievedAt: nowIso,
          sources: [],
          findings: [],
          limitations: ["External web search provider is not configured or unavailable."],
          status: "unavailable",
        });
        return {
          success: true,
          data: report,
          executionTimeMs: Date.now() - startTime,
          estimatedCost: 0,
          promptName: "research",
          promptVersion: "v1",
          requestId: execCtx.requestId,
        };
      }
      throw err;
    }

    execCtx.signal?.throwIfAborted();

    // 2. Normalize & deduplicate candidate URLs
    const candidates = normalizeSearchResults(searchResponse.results, maxSources);
    if (candidates.length === 0) {
      const nowIso = new Date().toISOString();
      const report = validateResearchReport({
        schemaVersion: RESEARCH_REPORT_SCHEMA_VERSION,
        researchId,
        query,
        topic: validated.topic,
        locale: execCtx.locale,
        generatedAt: nowIso,
        retrievedAt: searchResponse.retrievedAt || nowIso,
        sources: [],
        findings: [],
        limitations: ["Web search returned no valid public sources for this query."],
        status: "insufficient_evidence",
      });
      return {
        success: true,
        data: report,
        executionTimeMs: Date.now() - startTime,
        estimatedCost: 0,
        promptName: "research",
        promptVersion: "v1",
        requestId: execCtx.requestId,
      };
    }

    // 3. Fetch each candidate via SSRF-hardened SafeWebFetcher & assign deterministic sourceIds
    const sources: ResearchSource[] = [];
    let retrievedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < candidates.length; i++) {
      execCtx.signal?.throwIfAborted();
      const cand = candidates[i];
      const sourceId = `src_${i + 1}`;

      try {
        const page = await this.fetcher.fetchAndExtract(cand.url, {
          ...(execCtx.signal !== undefined && { signal: execCtx.signal }),
        });
        retrievedCount++;
        sources.push({
          sourceId,
          url: cand.url,
          canonicalUrl: page.canonicalUrl || cand.canonicalUrl,
          title: page.title || cand.title,
          publisher: page.publisher || cand.publisher,
          domain: page.domain || cand.domain,
          ...(page.publishedAt || cand.publishedAt ? { publishedAt: page.publishedAt || cand.publishedAt } : {}),
          retrievedAt: page.retrievedAt,
          snippet: cand.snippet,
          extractedContent: page.extractedText.slice(0, MAX_SOURCE_EXCERPT_LEN),
          retrievalStatus: "retrieved",
        });
      } catch (fetchErr: any) {
        if (execCtx.signal?.aborted || fetchErr?.code === "CANCELLED") {
          throw fetchErr;
        }
        failedCount++;
        limitations.push(`Source ${sourceId} (${cand.domain}) could not be retrieved: ${fetchErr?.code || "FETCH_ERROR"}.`);
        sources.push({
          sourceId,
          url: cand.url,
          canonicalUrl: cand.canonicalUrl,
          title: cand.title,
          publisher: cand.publisher,
          domain: cand.domain,
          ...(cand.publishedAt ? { publishedAt: cand.publishedAt } : {}),
          retrievedAt: searchResponse.retrievedAt || new Date().toISOString(),
          snippet: cand.snippet,
          retrievalStatus: "failed",
        });
      }
    }

    if (retrievedCount === 0) {
      const nowIso = new Date().toISOString();
      const report = validateResearchReport({
        schemaVersion: RESEARCH_REPORT_SCHEMA_VERSION,
        researchId,
        query,
        topic: validated.topic,
        locale: execCtx.locale,
        generatedAt: nowIso,
        retrievedAt: searchResponse.retrievedAt || nowIso,
        sources,
        findings: [],
        limitations: [...limitations, "No candidate web sources were accessible for evidence extraction."].slice(0, 20),
        status: "insufficient_evidence",
      });
      return {
        success: true,
        data: report,
        executionTimeMs: Date.now() - startTime,
        estimatedCost: 0,
        promptName: "research",
        promptVersion: "v1",
        requestId: execCtx.requestId,
      };
    }

    // 4. Synthesize findings via ExecutionFacade + PromptRegistry (strict untrusted data boundary)
    const untrustedPayload = sources
      .filter((s) => s.retrievalStatus === "retrieved")
      .map((s) => ({
        sourceId: s.sourceId,
        title: s.title,
        publisher: s.publisher,
        publishedAt: s.publishedAt || null,
        excerpt: (s.extractedContent || s.snippet || "").slice(0, 2500),
      }));

    const facadeResult = await aiExecutionFacade.execute<z.infer<typeof RawResearchSynthesisSchema>>({
      scope: "planner",
      featureId: execCtx.featureId || "research_synthesis",
      promptName: "research",
      promptVersion: "v1",
      input: {
        topic: validated.topic,
        audience: validated.audience || "General technical readers",
        language: execCtx.locale === "vi" ? "Vietnamese" : "English",
        sourcesJson: JSON.stringify(untrustedPayload, null, 2),
      },
      context: { language: execCtx.locale },
      responseFormat: "json",
      defaultModel: "fast",
      schema: RawResearchSynthesisSchema,
      ...(execCtx.userId ? { userId: execCtx.userId } : {}),
      ...(execCtx.signal ? { signal: execCtx.signal } : {}),
    });

    if (!facadeResult.success || !facadeResult.data) {
      throw facadeResult.error || new Error("ResearchAgent synthesis execution failed.");
    }

    // 5. Deterministically enforce provenance via EvidenceValidationService
    //    (strip fabricated sourceIds, require usable retrieved evidence, preserve conflicts)
    const {
      findings,
      droppedFabricatedRefs,
      downgradedUnsupported,
      warnings: findingWarnings,
    } = evidenceValidationService.validateAndNormalizeFindings(facadeResult.data.findings, sources);

    if (droppedFabricatedRefs > 0) {
      limitations.push(`Dropped ${droppedFabricatedRefs} invalid or fabricated source reference(s) from model output.`);
    }
    if (downgradedUnsupported > 0) {
      limitations.push(`Downgraded ${downgradedUnsupported} finding(s) lacking usable retrieved source evidence to "unverified".`);
    }
    for (const lim of facadeResult.data.limitations || []) {
      if (typeof lim === "string" && lim.trim() && limitations.length < 20) {
        limitations.push(lim.trim().slice(0, 400));
      }
    }

    const status: ResearchReportStatus =
      findings.length === 0
        ? "insufficient_evidence"
        : failedCount > 0
          ? "partial"
          : "completed";

    const nowIso = new Date().toISOString();
    const candidateReport = {
      schemaVersion: RESEARCH_REPORT_SCHEMA_VERSION,
      researchId,
      query,
      topic: validated.topic,
      locale: execCtx.locale,
      generatedAt: nowIso,
      retrievedAt: searchResponse.retrievedAt || nowIso,
      sources,
      findings,
      limitations: limitations.slice(0, 20),
      status,
    };

    const validation = evidenceValidationService.validateReport(candidateReport, {
      droppedFabricatedRefs,
      downgradedUnsupported,
      extraWarnings: findingWarnings,
    });

    const report = validateResearchReport({
      ...candidateReport,
      validationSummary: validation.summary,
    });

    return {
      success: true,
      data: report,
      ...(facadeResult.tokenUsage !== undefined && { tokenUsage: facadeResult.tokenUsage }),
      executionTimeMs: Date.now() - startTime,
      estimatedCost: facadeResult.estimatedCost ?? 0,
      promptName: "research",
      promptVersion: "v1",
      requestId: execCtx.requestId,
    };
  }
}

export const researchAgent = new ResearchAgent();
