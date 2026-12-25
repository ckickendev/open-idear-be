// =============================================================================
//  ARTICLE TRANSLATION WORKFLOW (Chunked & Formatting-Safe)
//  ai/workflow/translation.workflow.ts
//
//  Design Decisions:
//  - Freezes fenced code blocks, HTML <pre>/<code>, custom TipTap NodeViews
//    (image-placeholder, product-card, product-embed), <img> tags, inline code,
//    and Markdown link/image URLs behind atomic `[[OI_KEEP_N]]` tokens before
//    invoking the LLM so formatting and media references are never corrupted.
//  - Short articles (<= maxChunkChars) take a single-call fast path.
//  - Long articles split along semantic H2 (or paragraph) boundaries:
//      1. Chunk 0 translates first to produce authoritative title, description,
//         slug, and SEO metadata (plus the opening section).
//      2. Remaining chunks translate concurrently (bounded concurrency) using
//         the finalized localized title/description for terminology consistency.
//  - Each chunk verifies every `[[OI_KEEP_N]]` token survived; if any token is
//    dropped by the model, that chunk is retried once with an explicit reminder.
//  - Respects cooperative AbortSignal cancellation between chunks.
// =============================================================================

import { Workflow } from "./executor";
import { TranslatorAgent, type TranslatorInput } from "../agent/translator.agent";
import type { TranslatorOutput } from "../agent/translator.schema";
import type { AgentOptions } from "../agent/types";
import {
  DEFAULT_MAX_CHUNK_CHARS,
  DEFAULT_TRANSLATION_CONCURRENCY,
  freezeProtectedBlocks,
  getTokensInChunk,
  restoreProtectedBlocks,
  runWithConcurrency,
  splitIntoTranslationChunks,
} from "./translationChunker";

export interface ArticleTranslationResult extends TranslatorOutput {
  readonly sourceLocale: string;
  readonly targetLocale: string;
  readonly chunkCount: number;
  readonly protectedBlockCount: number;
  readonly missingProtectedTokens?: string[];
}

export interface ArticleTranslationWorkflowOptions {
  readonly maxChunkChars?: number;
  readonly concurrency?: number;
}

const TOKEN_PRESERVATION_INSTRUCTION =
  "CRITICAL: Preserve every placeholder token like [[OI_KEEP_0]], [[OI_KEEP_1]], etc. verbatim and in the exact same structural position. Never translate, alter, wrap, renumber, or delete any [[OI_KEEP_*]] token.";

const IMAGE_TEXT_INSTRUCTION =
  'Every <figcaption data-oi-caption="N"> or <figcaption data-oi-alt="N"> element holds the caption or alt text of the image token next to it. Translate the text inside, and keep the element, its attribute and its position exactly as they are.';

function hasTranslatableText(chunk: string): boolean {
  const withoutTokens = chunk.replace(/\[\[\s*OI_KEEP_\d+\s*\]\]/g, "");
  const withoutHtmlTags = withoutTokens.replace(/<[^>]+>/g, "");
  return /[\p{L}\p{N}]/u.test(withoutHtmlTags);
}

export class ArticleTranslationWorkflow extends Workflow<
  TranslatorInput,
  ArticleTranslationResult
> {
  private readonly agent: TranslatorAgent;
  private readonly maxChunkChars: number;
  private readonly concurrency: number;

  /**
   * @param translatorAgent Injected TranslatorAgent instance (Dependency Injection).
   * @param workflowOptions Optional chunk size and concurrency overrides.
   */
  constructor(
    translatorAgent?: TranslatorAgent,
    workflowOptions: ArticleTranslationWorkflowOptions = {},
  ) {
    const agent = translatorAgent || new TranslatorAgent();
    super([{ agent }]);
    this.agent = agent;
    this.maxChunkChars =
      workflowOptions.maxChunkChars && workflowOptions.maxChunkChars > 0
        ? workflowOptions.maxChunkChars
        : DEFAULT_MAX_CHUNK_CHARS;
    this.concurrency =
      workflowOptions.concurrency && workflowOptions.concurrency > 0
        ? workflowOptions.concurrency
        : DEFAULT_TRANSLATION_CONCURRENCY;
  }

  private async translateChunkWithVerification(
    params: {
      chunk: string;
      chunkIndex: number;
      totalChunks: number;
      sourceLocale: string;
      targetLocale: string;
      sourceTitle: string;
      sourceDescription: string;
      baseInstructions: string;
      expectedTokens: ReadonlyMap<string, string>;
    },
    options: AgentOptions,
  ): Promise<{ output: TranslatorOutput; restoredContent: string; missingTokens: string[] }> {
    const {
      chunk,
      chunkIndex,
      totalChunks,
      sourceLocale,
      targetLocale,
      sourceTitle,
      sourceDescription,
      baseInstructions,
      expectedTokens,
    } = params;

    const partInstruction =
      totalChunks > 1
        ? chunkIndex === 0
          ? `This is PART 1 of ${totalChunks} of the article body. Translate the title, description, slug, SEO metadata, and ONLY this opening part. Do not fabricate a conclusion.`
          : `This is PART ${chunkIndex + 1} of ${totalChunks} of the article body. Keep terminology consistent with the localized title "${sourceTitle}". Translate ONLY this section; do not repeat the introduction or add an extra conclusion.`
        : "";

    const runAttempt = async (extraReminder?: string): Promise<TranslatorOutput> => {
      if (options.signal?.aborted) {
        const err = new Error("Translation was aborted.");
        err.name = "AbortError";
        throw err;
      }

      const normalizedInput: TranslatorInput = {
        sourceLocale,
        targetLocale,
        sourceTitle,
        sourceDescription,
        sourceContent: chunk,
        additionalInstructions: [
          baseInstructions,
          partInstruction,
          expectedTokens.size > 0 ? TOKEN_PRESERVATION_INSTRUCTION : "",
          chunk.includes("<figcaption data-oi-") ? IMAGE_TEXT_INSTRUCTION : "",
          extraReminder || "",
        ]
          .filter(Boolean)
          .join(" "),
      };

      const agentResult = await this.agent.execute(normalizedInput, {
        ...options,
        context: {
          ...(options.context || {}),
          language: targetLocale,
        },
      });

      if (!agentResult.success || !agentResult.data) {
        throw new Error(
          totalChunks > 1
            ? `Article translation failed on part ${chunkIndex + 1} of ${totalChunks}.`
            : "Article translation failed.",
        );
      }

      return agentResult.data;
    };

    // Attempt 1
    let output = await runAttempt();
    let restored = restoreProtectedBlocks(output.content, expectedTokens);

    // Retry once if the model dropped any protected placeholder token
    if (restored.missingTokens.length > 0 && !options.signal?.aborted) {
      const missingList = restored.missingTokens.join(", ");
      const retryReminder = `PREVIOUS ATTEMPT DROPPED REQUIRED TOKENS: ${missingList}. You MUST include every single one of these exact tokens in your translated content.`;
      output = await runAttempt(retryReminder);
      restored = restoreProtectedBlocks(output.content, expectedTokens);

      if (restored.missingTokens.length > 0) {
        console.warn(
          `[ArticleTranslationWorkflow] Chunk ${chunkIndex + 1}/${totalChunks} still missing protected tokens after retry: ${restored.missingTokens.join(", ")}`,
        );
      }
    }

    return {
      output,
      restoredContent: restored.restored,
      missingTokens: restored.missingTokens,
    };
  }

  /**
   * Executes chunked, formatting-safe article translation with locale validation
   * and cooperative AbortSignal support.
   */
  public override async execute(
    input: TranslatorInput,
    options: AgentOptions = {},
  ): Promise<ArticleTranslationResult> {
    const rawTitle = input.sourceTitle || input.title || "";
    const rawContent = input.sourceContent || input.content || "";
    const rawDescription = input.sourceDescription || input.description || "";

    if (!rawTitle.trim() || !rawContent.trim()) {
      throw new Error("Article translation requires non-empty title and content.");
    }

    const sourceLocale = (input.sourceLocale || "en").toLowerCase();
    const targetLocale = (input.targetLocale || "vi").toLowerCase();

    if (sourceLocale === targetLocale) {
      throw new Error("Source locale and target locale must be different for translation.");
    }

    const defaultInstructions =
      targetLocale === "vi"
        ? "MANDATORY: Translate ALL headings, paragraphs, bullet points, and text in the article body into natural, fluent Vietnamese. Preserve code blocks and technical identifiers untouched."
        : "MANDATORY: Translate all headings, paragraphs, and explanations in the article body into natural technical English.";

    const baseInstructions = [defaultInstructions, input.additionalInstructions || ""]
      .filter(Boolean)
      .join(" ");

    // 1. Freeze code blocks, TipTap NodeViews, <img> tags, inline code, and URLs
    const frozen = freezeProtectedBlocks(rawContent);

    // 2. Split into semantic chunks (single chunk for short/medium articles)
    const chunks = splitIntoTranslationChunks(
      frozen.text,
      frozen.isHtml,
      this.maxChunkChars,
    );

    const joinSeparator = frozen.isHtml ? "\n" : "\n\n";
    const allMissingTokens: string[] = [];

    // 3. Translate chunk 0 first to obtain authoritative metadata (title, description, slug, seo)
    const firstChunkTokens = getTokensInChunk(chunks[0], frozen.tokens);
    const firstResult = await this.translateChunkWithVerification(
      {
        chunk: chunks[0],
        chunkIndex: 0,
        totalChunks: chunks.length,
        sourceLocale,
        targetLocale,
        sourceTitle: rawTitle,
        sourceDescription: rawDescription,
        baseInstructions,
        expectedTokens: firstChunkTokens,
      },
      options,
    );
    allMissingTokens.push(...firstResult.missingTokens);

    if (chunks.length === 1) {
      return {
        ...firstResult.output,
        content: firstResult.restoredContent,
        sourceLocale,
        targetLocale,
        chunkCount: 1,
        protectedBlockCount: frozen.tokens.size,
        ...(allMissingTokens.length > 0 ? { missingProtectedTokens: allMissingTokens } : {}),
      };
    }

    // 4. Translate remaining chunks with bounded concurrency, preserving order
    const localizedTitle = firstResult.output.title || rawTitle;
    const localizedDescription = firstResult.output.description || rawDescription;

    const remainingTasks = chunks.slice(1).map((chunk, offset) => async () => {
      const chunkIndex = offset + 1;
      const chunkTokens = getTokensInChunk(chunk, frozen.tokens);

      // Skip LLM call if this chunk contains only protected tokens / whitespace
      if (!hasTranslatableText(chunk)) {
        const directRestore = restoreProtectedBlocks(chunk, chunkTokens);
        return {
          restoredContent: directRestore.restored,
          missingTokens: directRestore.missingTokens,
        };
      }

      const res = await this.translateChunkWithVerification(
        {
          chunk,
          chunkIndex,
          totalChunks: chunks.length,
          sourceLocale,
          targetLocale,
          sourceTitle: localizedTitle,
          sourceDescription: localizedDescription,
          baseInstructions,
          expectedTokens: chunkTokens,
        },
        options,
      );
      return {
        restoredContent: res.restoredContent,
        missingTokens: res.missingTokens,
      };
    });

    const remainingResults = await runWithConcurrency(
      remainingTasks,
      this.concurrency,
      options.signal,
    );

    const assembledParts = [firstResult.restoredContent];
    for (const part of remainingResults) {
      assembledParts.push(part.restoredContent);
      allMissingTokens.push(...part.missingTokens);
    }

    return {
      ...firstResult.output,
      content: assembledParts.join(joinSeparator),
      sourceLocale,
      targetLocale,
      chunkCount: chunks.length,
      protectedBlockCount: frozen.tokens.size,
      ...(allMissingTokens.length > 0 ? { missingProtectedTokens: allMissingTokens } : {}),
    };
  }
}

export {
  freezeProtectedBlocks,
  restoreProtectedBlocks,
  splitIntoTranslationChunks,
  getTokensInChunk,
  runWithConcurrency,
} from "./translationChunker";
