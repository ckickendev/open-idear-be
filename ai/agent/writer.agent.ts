// =============================================================================
//  CANONICAL WRITER AGENT (Sprint 3 WP5.1B)
//  ai/agent/writer.agent.ts
//
//  Design Decisions:
//  - Single canonical WriterAgent for both JSON (`execute`) and SSE streaming
//    (`executeStream`) article generation.
//  - Accepts BOTH canonical `outline: ContentOutline` (with optional `brief:
//    ContentBrief`, preserving introduction, section purposes, key points,
//    conclusion, and FAQ without lossy flattening) AND legacy `plan: PlannerOutline`.
//  - Strictly stateless per execution: heading validation uses local variables
//    inside `execute()` (Phase 0 concurrency fix preserved).
//  - Optionally builds `blocks-v1` and sanitized authoritative `html` when
//    requested by callers (`includeBlocks` / `includeHtml`).
// =============================================================================

import { BaseAgent } from "./base.agent";
import { WriterSchema, type WriterOutput } from "./writer.schema";
import type { PlannerOutline } from "./planner.schema";
import type { ContentBrief, ContentOutline } from "../content-studio/schemas";
import { ContentStructureService, type ArticleBlock } from "../content/contentStructure.service";
import {
  evidenceValidationService,
  GROUNDED_RESEARCH_MARKER,
  type ResearchReport,
} from "../research";
import type { AgentOptions, AgentResult } from "./types";
import type { TokenUsage } from "../provider/types";
const { marked } = require("marked");
const { sanitizeArticleHtml } = require("../../utils/articleContract");

export interface WriterInput extends Record<string, any> {
  /** Canonical structured ContentOutline (preferred) */
  readonly outline?: ContentOutline;
  /** Optional ContentBrief accompanying a canonical ContentOutline */
  readonly brief?: ContentBrief;
  /** @deprecated Legacy PlannerOutline; retained for backward-compatible callers */
  readonly plan?: PlannerOutline;
  /** Optional WP6.2 structured ResearchReport for grounded writing */
  readonly researchReport?: ResearchReport;
  /** Custom operational or context directives */
  readonly additionalInstructions?: string;
  /** Optional: also structure markdown into blocks-v1 */
  readonly includeBlocks?: boolean;
  /** Optional: also render sanitized authoritative HTML */
  readonly includeHtml?: boolean;
}

export interface ExtendedWriterOutput extends WriterOutput {
  readonly blocks?: ArticleBlock[];
  readonly html?: string;
  readonly contentVersion?: "blocks-v1" | "html-v1";
}

/**
 * Pure per-invocation normalizer bridging canonical `ContentOutline` (+ optional
 * `ContentBrief`) or legacy `PlannerOutline` into the prompt payload and
 * heading verification list without mutating instance state or discarding fields.
 */
export function normalizeWriterExecutionInput(input: WriterInput): {
  promptPayload: Record<string, any>;
  expectedHeadings: string[];
} {
  if (input.outline && Array.isArray(input.outline.sections)) {
    const outline = input.outline;
    const brief = input.brief;

    const synthesizedPlan: PlannerOutline = {
      title: outline.title,
      difficulty: "intermediate",
      estimatedReadingTime: Math.max(5, outline.sections.length * 2),
      keywords: [outline.title],
      outline: outline.sections.map((section) => ({
        title: section.heading,
        description: [
          section.purpose ? `Purpose: ${section.purpose}` : "",
          Array.isArray(section.keyPoints) && section.keyPoints.length > 0
            ? `Key points: ${section.keyPoints.join("; ")}`
            : "",
        ]
          .filter(Boolean)
          .join(" | "),
        level: 2,
      })),
    };

    const structuredDirectives: string[] = [];
    if (brief) {
      structuredDirectives.push(
        `Target Audience: ${Array.isArray(brief.targetAudience) ? brief.targetAudience.join(", ") : ""}`,
        `Tone: ${brief.tone}`,
        `Length: ${brief.length}`,
        `Category: ${brief.category}`,
        `Objective: ${brief.objective}`
      );
    }
    if (outline.introduction) {
      structuredDirectives.push(`Required Introduction Direction: ${outline.introduction}`);
    }
    if (outline.conclusion) {
      structuredDirectives.push(`Required Conclusion Direction: ${outline.conclusion}`);
    }
    if (Array.isArray(outline.faq) && outline.faq.length > 0) {
      const faqLines = outline.faq
        .map((item, idx) => `${idx + 1}. Q: ${item.question} (Direction: ${item.answerDirection})`)
        .join("\n");
      structuredDirectives.push(`Include a Frequently Asked Questions section answering:\n${faqLines}`);
    }
    if (input.additionalInstructions && input.additionalInstructions.trim()) {
      structuredDirectives.push(input.additionalInstructions.trim());
    }
    if (
      input.researchReport &&
      !(input.additionalInstructions && input.additionalInstructions.includes(GROUNDED_RESEARCH_MARKER))
    ) {
      const groundedBlock = evidenceValidationService.formatGroundedResearchForWriter(input.researchReport);
      if (groundedBlock) {
        structuredDirectives.push(groundedBlock);
      }
    }

    const expectedHeadings = outline.sections.map((s) => s.heading.toLowerCase().trim());
    return {
      promptPayload: {
        ...input,
        plan: synthesizedPlan,
        additionalInstructions: structuredDirectives.filter(Boolean).join("\n\n"),
      },
      expectedHeadings,
    };
  }

  const expectedHeadings = Array.isArray(input?.plan?.outline)
    ? input.plan.outline.map((item) => item.title.toLowerCase().trim())
    : [];

  if (
    input.researchReport &&
    !(input.additionalInstructions && input.additionalInstructions.includes(GROUNDED_RESEARCH_MARKER))
  ) {
    const groundedBlock = evidenceValidationService.formatGroundedResearchForWriter(input.researchReport);
    if (groundedBlock) {
      const merged = [input.additionalInstructions?.trim() ?? "", groundedBlock]
        .filter(Boolean)
        .join("\n\n");
      return {
        promptPayload: {
          ...input,
          additionalInstructions: merged,
        },
        expectedHeadings,
      };
    }
  }

  return {
    promptPayload: input,
    expectedHeadings,
  };
}

export class WriterAgent extends BaseAgent<WriterInput, WriterOutput> {
  readonly name = "WriterAgent";
  protected readonly defaultModel = "quality";
  protected readonly promptName = "writer";
  protected readonly responseFormat = "json";
  protected override readonly schema = WriterSchema;

  /**
   * Executes article generation and validates heading preservation using
   * strictly execution-local state (zero shared mutable instance fields),
   * making shared WriterAgent instances safe for concurrent calls.
   */
  override async execute(
    input: WriterInput,
    options: AgentOptions = {}
  ): Promise<AgentResult<ExtendedWriterOutput>> {
    const { promptPayload, expectedHeadings } = normalizeWriterExecutionInput(input);
    const result = await super.execute(promptPayload as WriterInput, options);

    if (!WriterAgent.verifyHeadingPreservation(result.data.markdown, expectedHeadings)) {
      throw new Error(`Validation failed for ${this.name} response output semantics.`);
    }

    let enrichedData: ExtendedWriterOutput = result.data;
    if (input.includeBlocks || input.includeHtml) {
      const blocks = input.includeBlocks
        ? (ContentStructureService.buildArticleStructure({ markdown: result.data.markdown }).blocks as ArticleBlock[])
        : undefined;
      const html = input.includeHtml
        ? sanitizeArticleHtml(marked.parse(result.data.markdown))
        : undefined;

      enrichedData = {
        ...result.data,
        ...(blocks !== undefined && { blocks }),
        ...(html !== undefined && { html }),
        ...(html !== undefined
          ? { contentVersion: "html-v1" as const }
          : blocks !== undefined
            ? { contentVersion: "blocks-v1" as const }
            : {}),
      };
    }

    return {
      ...result,
      data: enrichedData,
    };
  }

  /**
   * Streams article generation chunks, accepting either canonical `ContentOutline`
   * (+ optional `ContentBrief`) or legacy `PlannerOutline`.
   */
  override async *executeStream(
    input: WriterInput,
    options: AgentOptions = {}
  ): AsyncGenerator<string, TokenUsage, undefined> {
    const { promptPayload } = normalizeWriterExecutionInput(input);
    return yield* super.executeStream(promptPayload as WriterInput, options);
  }

  /**
   * Validates that all planned outline headings exist in the generated markdown text.
   * Static and pure for easy unit testing without instantiating full agent classes.
   */
  public static verifyHeadingPreservation(markdown: string, headings: string[]): boolean {
    if (!markdown || markdown.trim().length === 0) {
      console.error("[WriterAgent] Heading verification failed: markdown content is empty.");
      return false;
    }

    const lowerMarkdown = markdown.toLowerCase();
    for (const heading of headings) {
      if (!lowerMarkdown.includes(heading)) {
        console.error(
          `[WriterAgent] Heading structure check failed: generated content is missing planned heading "${heading}".`
        );
        return false;
      }
    }

    return true;
  }

  /**
   * Stateless baseline semantic verification: markdown must be non-empty.
   * Per-request outline heading verification is performed with local state in execute().
   */
  protected override async validate(data: WriterOutput): Promise<boolean> {
    return Boolean(data && typeof data.markdown === "string" && data.markdown.trim().length > 0);
  }
}
