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
import { formatAngle, type ContentBrief, type ContentOutline } from "../content-studio/schemas";
import { ContentStructureService, type ArticleBlock } from "../content/contentStructure.service";
import {
  evidenceValidationService,
  GROUNDED_RESEARCH_MARKER,
  type ResearchReport,
} from "../research";
import type { AgentOptions, AgentResult } from "./types";
import type { TokenUsage } from "../provider/types";
import { replacementModel } from "../execution/modelFallback";
const { marked } = require("marked");
const { sanitizeArticleHtml } = require("../../utils/articleContract");
const writingStyleService = require("../../services/writingStyle.services");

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
          section.visual?.type === "diagram"
            ? `Diagram: this section needs one fenced \`\`\`mermaid block that shows: ${section.visual.description}`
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
        `Length: ${lengthDirective(brief.length, outline.sections.length)}`,
        `Category: ${brief.category}`,
        `Objective: ${brief.objective}`
      );
      if (brief.format) structuredDirectives.push(`Format: ${brief.format}`);
      const angle = formatAngle(brief.angle);
      if (angle) structuredDirectives.push(`ANGLE (build the article around this):\n${angle}`);
      if (brief.authorInput?.trim()) {
        structuredDirectives.push(`AUTHOR'S INPUT (use it, and add nothing to it):\n${brief.authorInput.trim()}`);
      }
    }
    if (outline.introduction) {
      structuredDirectives.push(`Required Introduction Direction: ${outline.introduction}`);
    }
    if (outline.opening?.trim()) {
      structuredDirectives.push(`CHOSEN OPENING (use unchanged as the first paragraph):\n${outline.opening.trim()}`);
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

/** Turns "Medium — 1,500–2,500 words" into a target the writer can follow section by section. */
export function lengthDirective(length: string, sectionCount: number): string {
  const [min, max] = (length?.match(/\d[\d,.]*/g) ?? []).map((n) => Number(n.replace(/[,.]/g, "")));
  if (!min || !max || max < min || sectionCount < 1) return length;
  const perSection = Math.round((min + max) / 2 / sectionCount / 50) * 50;
  return `${length}. An article under ${min} words is unfinished. Write about ${perSection} words per main section, not counting code and diagrams. Vietnamese needs more words than English for the same content, so aim for the upper half of the range.`;
}

/** Adds the author's saved writing style examples, when they have any in the article's language. */
async function withWritingStyle(payload: Record<string, any>, options: AgentOptions): Promise<WriterInput> {
  const context = options.context as { userId?: string; language?: string } | undefined;
  const style: string = await writingStyleService.getPromptBlock(
    options.userId || context?.userId,
    context?.language || payload.language || "en"
  );
  if (!style) return payload;
  return {
    ...payload,
    additionalInstructions: [payload.additionalInstructions?.trim(), style].filter(Boolean).join("\n\n"),
  };
}

const toArticleBlocks = (markdown: string): ArticleBlock[] =>
  ContentStructureService.buildArticleStructure({ markdown }).blocks as ArticleBlock[];
const toArticleHtml = (markdown: string): string => sanitizeArticleHtml(marked.parse(markdown));

/** The same article with new Markdown: everything derived from the text is rebuilt. */
export function withMarkdown(data: ExtendedWriterOutput, markdown: string): ExtendedWriterOutput {
  const wordCount = markdown.split(/\s+/).filter(Boolean).length;
  return {
    ...data,
    markdown,
    wordCount,
    estimatedReadingTime: Math.max(1, Math.ceil(wordCount / 225)),
    ...(data.blocks !== undefined && { blocks: toArticleBlocks(markdown) }),
    ...(data.html !== undefined && { html: toArticleHtml(markdown) }),
  };
}

/** A used-up quota or a rejected Claude key must not cost the author the article. Other errors are thrown again. */
function withReplacementModel(err: unknown, options: AgentOptions): AgentOptions {
  const fallback = replacementModel(err, options.modelOverride ?? "writer");
  if (!fallback) throw err;
  console.warn(`[WriterAgent] The chosen model is not available. Writing with ${fallback}.`);
  options.onModelFallback?.(fallback);
  return { ...options, modelOverride: fallback };
}

export class WriterAgent extends BaseAgent<WriterInput, WriterOutput> {
  readonly name = "WriterAgent";
  protected readonly defaultModel = "writer";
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
    const payload = await withWritingStyle(promptPayload, options);
    let result: AgentResult<WriterOutput> | undefined;
    for (let current = options; !result; ) {
      try {
        result = await super.execute(payload, current);
      } catch (err) {
        current = withReplacementModel(err, current);
      }
    }

    if (!WriterAgent.verifyHeadingPreservation(result.data.markdown, expectedHeadings)) {
      throw new Error(`Validation failed for ${this.name} response output semantics.`);
    }

    let enrichedData: ExtendedWriterOutput = result.data;
    if (input.includeBlocks || input.includeHtml) {
      const blocks = input.includeBlocks ? toArticleBlocks(result.data.markdown) : undefined;
      const html = input.includeHtml ? toArticleHtml(result.data.markdown) : undefined;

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
    const payload = await withWritingStyle(promptPayload, options);
    let started = false;
    for (let current = options; ; ) {
      try {
        const stream = super.executeStream(payload, current);
        for (let step = await stream.next(); ; step = await stream.next()) {
          if (step.done) return step.value;
          started = true;
          yield step.value;
        }
      } catch (err) {
        if (started) throw err;
        current = withReplacementModel(err, current);
      }
    }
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
