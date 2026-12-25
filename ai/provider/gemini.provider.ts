// =============================================================================
//  GEMINI PROVIDER
//  ai/provider/gemini.provider.ts
//
//  THE ONLY FILE IN THE ENTIRE CODEBASE THAT IMPORTS @google/generative-ai.
//
//  Responsibilities:
//  1. Model alias resolution  — "fast" / "quality" / "vision" → Gemini model ID
//  2. Message format adapter  — AIMessage[] → Gemini Content[] + systemInstruction
//  3. generate()              — blocking text call with retry
//  4. generateJSON<T>()       — blocking JSON call with response_mime_type + parsing
//  5. stream()                — async generator yielding text chunks + final TokenUsage
//  6. withRetry()             — exponential backoff for retryable errors
//  7. Error normalization     — all Gemini SDK errors become AIError
//
//  Design decisions:
//  - A single GoogleGenerativeAI client is created once in the constructor.
//    It is never shared between provider instances (each instance = its own key).
//  - Models are instantiated per-call via _getModel(), not cached, because
//    generation config (temperature, maxOutputTokens) varies per request.
//  - System messages in AIMessage[] are extracted and passed as Gemini's
//    `systemInstruction` param, because Gemini does not allow "system" in
//    its Contents array — only "user" and "model" roles are valid there.
//  - generateJSON uses responseMimeType: "application/json" to force clean
//    JSON output from Gemini (no code fences), with a JSON.parse fallback
//    that strips fences if an older model ignores the MIME type.
//  - The AbortSignal from CompletionOptions is checked between retry attempts
//    and before yield in stream(). Gemini's SDK does not natively accept a
//    signal, so cancellation is cooperative, not preemptive.
// =============================================================================

import {
  GoogleGenerativeAI,
  type GenerativeModel,
  type Content,
  type GenerationConfig,
  type Part,
} from "@google/generative-ai";

import type {
  AIProvider,
  AIMessage,
  AICompletion,
  AIJSONResult,
  CompletionOptions,
  TokenUsage,
} from "./types";

import { AIError } from "./types";

import {
  SELECTABLE_CONTENT_MODELS,
  getModelProfile,
  getModelTimeoutMs,
  resolveModel,
} from "../config/models";
import { classifyAIError } from "../execution/retryPolicy";
const { redactSensitiveText } = require("../../utils/sanitizeError");

const MAX_OUTPUT_TOKENS_CEILING = (() => {
  const parsed = parseInt(process.env.AI_MAX_OUTPUT_TOKENS_CEILING || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16384;
})();

const DEFAULT_GEMINI_REQUEST_TIMEOUT_MS = (() => {
  const parsed = parseInt(process.env.AI_PROVIDER_REQUEST_TIMEOUT_MS || "", 10);
  return Number.isFinite(parsed) && parsed >= 5000 ? parsed : 150000;
})();

/**
 * Thinking models spend part of maxOutputTokens on reasoning. This room is added on top
 * of the caller's limit so the answer itself is not cut short.
 */
const THINKING_TOKEN_ROOM = { low: 4096, medium: 16384, high: 32768 } as const;

/** The SDK's types predate thinkingConfig, but it sends unknown fields to the API unchanged. */
type GeminiGenerationConfig = GenerationConfig & {
  thinkingConfig?: { thinkingLevel: "low" | "medium" | "high" };
};

// Retry and failover governance is owned centrally by ai/execution/retryPolicy.ts.
// GeminiProvider executes strictly 1 SDK call per invocation (zero nested retries).

// ─── Token Usage Defaults ─────────────────────────────────────────────────────

const ZERO_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

// =============================================================================
//  GeminiProvider
// =============================================================================

export class GeminiProvider implements AIProvider {
  readonly id = "gemini";
  private readonly client: GoogleGenerativeAI;

  /**
   * @param apiKey  Gemini API key (from process.env.GEMINI_API_KEY).
   *                Passed explicitly — no env reads inside this class.
   */
  constructor(apiKey: string) {
    if (!apiKey) {
      throw new Error("GeminiProvider requires a non-empty API key.");
    }
    this.client = new GoogleGenerativeAI(apiKey);
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PUBLIC: generate()
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Single-attempt blocking text generation.
   * Retry and model failover are governed externally by ai/execution/retryPolicy.ts.
   */
  async generate(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): Promise<AICompletion> {
    this._throwIfAborted(options.signal);
    const modelId = resolveModel(options.model);

    try {
      const { model, systemInstruction, contents } =
        this._prepareRequest(messages, options, modelId);
      const generationConfig = this._buildGenerationConfig(options, modelId);

      const result = await model.generateContent(
        {
          contents,
          generationConfig,
          ...(systemInstruction ? { systemInstruction } : {}),
        },
        { timeout: getModelTimeoutMs(modelId, DEFAULT_GEMINI_REQUEST_TIMEOUT_MS) }
      );
      this._throwIfAborted(options.signal);

      const response = result.response;
      const text = response.text();

      return {
        text,
        usage: this._extractUsage(response.usageMetadata),
      };
    } catch (err: any) {
      if (err instanceof AIError) throw err;
      this._throwIfAborted(options.signal);
      throw this._normalizeError(err, modelId);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PUBLIC: generateJSON<T>()
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Single-attempt structured JSON generation.
   * Retry, failover, and JSON self-healing are governed externally by ExecutionPipeline/retryPolicy.
   *
   * @throws {AIError} code="parse_error" if the model returns invalid JSON.
   */
  async generateJSON<T = unknown>(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): Promise<AIJSONResult<T>> {
    this._throwIfAborted(options.signal);
    const modelId = resolveModel(options.model || "fast");

    try {
      const { model, systemInstruction, contents } =
        this._prepareRequest(messages, options, modelId);

      const generationConfig: GenerationConfig = {
        ...this._buildGenerationConfig(options, modelId),
        responseMimeType: "application/json",
      };

      const result = await model.generateContent(
        {
          contents,
          generationConfig,
          ...(systemInstruction ? { systemInstruction } : {}),
        },
        { timeout: getModelTimeoutMs(modelId, DEFAULT_GEMINI_REQUEST_TIMEOUT_MS) }
      );
      this._throwIfAborted(options.signal);

      const response = result.response;
      const rawText = response.text();
      const data = this._parseJSON<T>(rawText);

      return {
        data,
        usage: this._extractUsage(response.usageMetadata),
      };
    } catch (err: any) {
      if (err instanceof AIError) throw err;
      this._throwIfAborted(options.signal);
      throw this._normalizeError(err, modelId);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PUBLIC: stream()
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Single-attempt streaming text generation for the resolved model.
   * Pre-first-token retry/failover is governed externally by ExecutionFacade.executeStream().
   * Never retries mid-stream after tokens have been yielded.
   */
  async *stream(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): AsyncGenerator<string, TokenUsage, undefined> {
    this._throwIfAborted(options.signal);
    const modelId = resolveModel(options.model || "default");

    const { model, systemInstruction, contents } = this._prepareRequest(
      messages,
      options,
      modelId
    );
    const generationConfig = this._buildGenerationConfig(options, modelId);

    let streamResult;
    try {
      streamResult = await model.generateContentStream(
        {
          contents,
          generationConfig,
          ...(systemInstruction ? { systemInstruction } : {}),
        },
        { timeout: getModelTimeoutMs(modelId, DEFAULT_GEMINI_REQUEST_TIMEOUT_MS) }
      );
      // Prevent unhandled promise rejection if stream errors during iteration
      streamResult.response.catch(() => {});
    } catch (err) {
      if (err instanceof AIError) throw err;
      this._throwIfAborted(options.signal);
      throw this._normalizeError(err, modelId);
    }

    try {
      let hasCandidates = false;
      let finished = false;
      for await (const chunk of streamResult.stream) {
        if (options.signal?.aborted) {
          throw new AIError(
            "Stream cancelled by caller.",
            "cancelled",
            false,
            options.signal.reason
          );
        }

        // An overloaded Gemini sends its error as a normal event. The SDK passes it on as an
        // empty chunk and then fails with "Failed to parse stream", which hides the reason.
        const failure = (chunk as { error?: { code?: number; status?: string; message?: string } }).error;
        if (failure) {
          throw Object.assign(
            new Error(`[${failure.code ?? 503} ${failure.status ?? "UNAVAILABLE"}] ${failure.message ?? "Gemini stopped the stream."}`),
            { status: failure.code ?? 503 }
          );
        }

        if (chunk.candidates?.length) hasCandidates = true;
        if (chunk.candidates?.some((candidate) => candidate.finishReason)) finished = true;

        const text = chunk.text();
        if (text) {
          yield text;
        }
      }

      if (hasCandidates && !finished) {
        throw new AIError("Gemini ended the stream before the text was finished.", "network", true);
      }

      try {
        const finalResponse = await streamResult.response;
        return this._extractUsage(finalResponse?.usageMetadata);
      } catch {
        return ZERO_USAGE;
      }
    } catch (err) {
      if (err instanceof AIError) throw err;
      // Same overload, when the error event and the end of the stream arrive together
      if (err instanceof Error && /failed to parse stream/i.test(err.message)) {
        throw new AIError(
          "Gemini stopped in the middle of the text, usually because it is overloaded.",
          "service_unavailable", true, err, undefined, 503
        );
      }
      throw this._normalizeError(err, modelId);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: Request preparation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Converts provider-independent AIMessage[] into Gemini's wire format.
   *
   * Gemini specifics handled here (invisible to callers):
   * - "system" role → extracted as `systemInstruction` (Gemini does not
   *   allow system messages inside the Contents array).
   * - "assistant" role → mapped to Gemini's "model" role.
   * - Multiple system messages are concatenated (best effort).
   */
  private _prepareRequest(
    messages: AIMessage[],
    options: CompletionOptions,
    overrideModelId?: string
  ): {
    model: GenerativeModel;
    systemInstruction: string | undefined;
    contents: Content[];
  } {
    const systemMessages = messages.filter((m) => m.role === "system");
    const conversationMessages = messages.filter((m) => m.role !== "system");

    const systemInstruction =
      systemMessages.length > 0
        ? systemMessages
            .map((m) => {
              if (typeof m.content === "string") {
                return m.content;
              }
              return m.content
                .filter((p) => p.type === "text")
                .map((p) => (p as any).text)
                .join("\n");
            })
            .join("\n\n")
        : undefined;

    const contents: Content[] = conversationMessages.map((m) => {
      let parts: Part[] = [];
      if (typeof m.content === "string") {
        parts.push({ text: m.content } as Part);
      } else {
        parts = m.content.map((part) => {
          if (part.type === "text") {
            return { text: part.text } as Part;
          } else {
            return {
              inlineData: {
                mimeType: part.mimeType,
                data: part.base64Data,
              },
            } as Part;
          }
        });
      }

      return {
        role: m.role === "assistant" ? "model" : "user",
        parts,
      };
    });

    const modelId = overrideModelId || this._resolveModelAlias(options.model);
    const model = this.client.getGenerativeModel({ model: modelId });

    return { model, systemInstruction, contents };
  }

  /**
   * Builds Gemini's GenerationConfig from provider-independent CompletionOptions.
   * temperature is not sent: Google deprecated it and current models ignore it.
   */
  private _buildGenerationConfig(options: CompletionOptions, modelId: string): GeminiGenerationConfig {
    const config: GeminiGenerationConfig = {};
    const thinkingLevel = getModelProfile(modelId).thinking ? options.thinkingLevel ?? "low" : undefined;
    if (thinkingLevel) config.thinkingConfig = { thinkingLevel };
    if (options.maxOutputTokens !== undefined && Number.isFinite(options.maxOutputTokens)) {
      config.maxOutputTokens =
        Math.max(1, Math.min(Math.floor(options.maxOutputTokens), MAX_OUTPUT_TOKENS_CEILING)) +
        (thinkingLevel ? THINKING_TOKEN_ROOM[thinkingLevel] : 0);
    }
    return config;
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: Model alias resolution
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Resolves a semantic alias to a Gemini model ID.
   * Falls back to "default" if the alias is unknown.
   */
  private _resolveModelAlias(alias?: string): string {
    return resolveModel(alias);
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: JSON parsing
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Parses the model's raw text output as JSON.
   *
   * Even with responseMimeType: "application/json", older models or
   * edge cases can wrap output in markdown fences. This method strips
   * them before parsing.
   *
   * @throws {AIError} code="parse_error" if the text is not valid JSON.
   */
  private _parseJSON<T>(rawText: string): T {
    // Strip optional markdown code fences: ```json ... ``` or ``` ... ```
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    try {
      return JSON.parse(cleaned) as T;
    } catch (err) {
      throw new AIError(
        `Model returned invalid JSON. Raw output: ${cleaned.slice(0, 200)}`,
        "parse_error",
        false,
        err
      );
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: Token usage extraction
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Extracts token counts from Gemini's usageMetadata.
   * Returns ZERO_USAGE if metadata is absent (streaming chunks before final).
   */
  private _extractUsage(
    meta:
      | {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
          totalTokenCount?: number;
        }
      | undefined
  ): TokenUsage {
    if (!meta) return ZERO_USAGE;
    return {
      inputTokens: meta.promptTokenCount ?? 0,
      // Google bills thinking tokens as output
      outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
      totalTokens: meta.totalTokenCount ?? 0,
    };
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: Retry with exponential backoff
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Wraps an async operation with exponential backoff retry logic.
   *
   * Only errors where AIError.retryable === true trigger a retry.
   * Non-retryable errors (bad request, parse failure, cancellation) are
   * rethrown immediately without consuming retry budget.
   *
   * Jitter is added to each delay to reduce thundering herd under load.
   */
  // ──────────────────────────────────────────────────────────────────────────
  //  PRIVATE: Error normalization (delegates classification to retryPolicy.ts)
  // ──────────────────────────────────────────────────────────────────────────

  private _throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new AIError(
        "Request cancelled by caller.",
        "cancelled",
        false,
        signal.reason
      );
    }
  }

  private _normalizeError(err: unknown, modelId: string): AIError {
    if (err instanceof AIError) return err;

    const classified = classifyAIError(err);
    if (classified.code === "quota_exceeded" && getModelProfile(modelId).paidOnly) {
      const label = SELECTABLE_CONTENT_MODELS.find((m) => m.id === modelId)?.label || modelId;
      const error = new AIError(
        `${label} has no available quota on this API key. Turn on billing in Google AI Studio, or choose another model.`,
        classified.code,
        false,
        err,
        undefined,
        classified.statusCode
      );
      // Read by the HTTP error handler, so the author sees this message
      return Object.assign(error, { status: 402 });
    }
    if (classified.code === "quota_exceeded") {
      const label = SELECTABLE_CONTENT_MODELS.find((m) => m.id === modelId)?.label || modelId;
      return new AIError(
        `${label} has reached its request limit on this API key. Choose another model or try again tomorrow.`,
        classified.code, false, err, classified.retryAfterMs, classified.statusCode
      );
    }
    const rawMessage = err instanceof Error ? err.message : "Unknown provider error";
    const safeMessage = redactSensitiveText(rawMessage);

    return new AIError(
      safeMessage,
      classified.code,
      classified.retryable,
      err,
      classified.retryAfterMs,
      classified.statusCode
    );
  }
}
