// =============================================================================
//  ANTHROPIC CLAUDE PROVIDER (Zero-Dependency Native Fetch)
//  ai/provider/anthropic.provider.ts
//
//  Implements the canonical AIProvider contract for Anthropic Messages API
//  (https://api.anthropic.com/v1/messages).
//
//  Notes:
//  - Requires an Anthropic Console API key (ANTHROPIC_API_KEY=sk-ant-...).
//    (Consumer Claude Pro web subscriptions do not include API keys.)
//  - Supports generate(), generateJSON<T>(), and SSE stream() with AbortSignal.
//  - Strictly respects tsconfig exactOptionalPropertyTypes & noUnusedLocals.
// =============================================================================

import {
  AIError,
  type AIProvider,
  type AIMessage,
  type CompletionOptions,
  type AICompletion,
  type AIJSONResult,
  type TokenUsage,
} from "./types";

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_CLAUDE_MODEL = "claude-sonnet-4-5-20250929";
const DEFAULT_REQUEST_TIMEOUT_MS = 150_000;

function extractTextContent(content: AIMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function resolveAnthropicModel(modelOrAlias?: string): string {
  if (!modelOrAlias) return process.env.ANTHROPIC_WRITER_MODEL || DEFAULT_CLAUDE_MODEL;
  if (modelOrAlias.startsWith("claude-")) return modelOrAlias;
  if (modelOrAlias === "fast") return process.env.ANTHROPIC_FAST_MODEL || "claude-3-5-haiku-latest";
  return process.env.ANTHROPIC_WRITER_MODEL || DEFAULT_CLAUDE_MODEL;
}

function mapAnthropicMessages(messages: AIMessage[]): {
  system?: string;
  anthropicMessages: Array<{ role: "user" | "assistant"; content: string }>;
} {
  const systemParts: string[] = [];
  const anthropicMessages: Array<{ role: "user" | "assistant"; content: string }> = [];

  for (const msg of messages) {
    const text = extractTextContent(msg.content);
    if (!text) continue;
    if (msg.role === "system") {
      systemParts.push(text);
    } else {
      const role = msg.role === "assistant" ? "assistant" : "user";
      // Anthropic requires alternating roles; merge consecutive same-role messages
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === role) {
        prev.content = `${prev.content}\n\n${text}`;
      } else {
        anthropicMessages.push({ role, content: text });
      }
    }
  }

  if (anthropicMessages.length === 0) {
    anthropicMessages.push({ role: "user", content: "Proceed." });
  }

  const system = systemParts.join("\n\n").trim();
  return {
    ...(system ? { system } : {}),
    anthropicMessages,
  };
}

function stripJsonFences(raw: string): string {
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function mapHttpError(status: number, bodyText: string): AIError {
  const msg = `[Anthropic API ${status}] ${bodyText.slice(0, 400)}`;
  if (status === 401 || status === 403) {
    return new AIError(msg, "auth_error", false, undefined, undefined, status);
  }
  if (status === 404) {
    return new AIError(msg, "model_not_found", false, undefined, undefined, status);
  }
  if (status === 429) {
    return new AIError(msg, "rate_limited", true, undefined, undefined, status);
  }
  if (status >= 500 || status === 529) {
    return new AIError(msg, "service_unavailable", true, undefined, undefined, status);
  }
  if (status >= 400 && status < 500) {
    return new AIError(msg, "invalid_request", false, undefined, undefined, status);
  }
  return new AIError(msg, "model_error", false, undefined, undefined, status);
}

export class AnthropicProvider implements AIProvider {
  readonly id = "anthropic";
  private readonly apiKey: string;

  constructor(apiKey: string) {
    if (!apiKey || !apiKey.trim()) {
      throw new AIError("AnthropicProvider requires a non-empty ANTHROPIC_API_KEY.", "auth_error", false);
    }
    this.apiKey = apiKey.trim();
  }

  private _throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new AIError("Request cancelled by caller.", "cancelled", false, signal.reason);
    }
  }

  private _buildSignal(callerSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`Anthropic request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms.`));
    }, DEFAULT_REQUEST_TIMEOUT_MS);

    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timeoutId);
        callerSignal?.removeEventListener("abort", onCallerAbort);
      },
    };
  }

  async generate(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): Promise<AICompletion> {
    this._throwIfAborted(options.signal);
    const model = resolveAnthropicModel(options.model);
    const { system, anthropicMessages } = mapAnthropicMessages(messages);
    const { signal, cleanup } = this._buildSignal(options.signal);

    try {
      const resp = await fetch(ANTHROPIC_API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model,
          max_tokens: options.maxOutputTokens ?? 8192,
          ...(options.temperature !== undefined ? { temperature: Math.min(1, Math.max(0, options.temperature)) } : {}),
          ...(system ? { system } : {}),
          messages: anthropicMessages,
        }),
        signal,
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => resp.statusText);
        throw mapHttpError(resp.status, errText);
      }

      const data = (await resp.json()) as any;
      const text = Array.isArray(data?.content)
        ? data.content
            .filter((b: any) => b?.type === "text" && typeof b?.text === "string")
            .map((b: any) => b.text)
            .join("")
        : "";

      const inputTokens = Number(data?.usage?.input_tokens || 0);
      const outputTokens = Number(data?.usage?.output_tokens || 0);

      return {
        text,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
      };
    } catch (err: any) {
      if (err instanceof AIError) throw err;
      if (options.signal?.aborted) {
        throw new AIError("Request cancelled by caller.", "cancelled", false, err);
      }
      if (err?.name === "AbortError") {
        throw new AIError("Anthropic request timed out.", "timeout", true, err);
      }
      throw new AIError(err?.message || "Anthropic request failed.", "network", true, err);
    } finally {
      cleanup();
    }
  }

  async generateJSON<T = unknown>(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): Promise<AIJSONResult<T>> {
    const jsonMessages: AIMessage[] = [
      ...messages,
      {
        role: "user",
        content: "Respond strictly with a single valid JSON object. Do not wrap in markdown fences or add commentary.",
      },
    ];

    const completion = await this.generate(jsonMessages, {
      ...options,
      temperature: options.temperature ?? 0.3,
    });

    const cleaned = stripJsonFences(completion.text);
    try {
      const parsed = JSON.parse(cleaned) as T;
      return { data: parsed, usage: completion.usage };
    } catch (parseErr: any) {
      // Try extracting the outermost JSON object if the model added leading/trailing text
      const firstBrace = cleaned.indexOf("{");
      const lastBrace = cleaned.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          const recovered = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
          return { data: recovered, usage: completion.usage };
        } catch {
          // fall through to parse_error
        }
      }
      throw new AIError(
        `Anthropic returned invalid JSON: ${parseErr?.message || "parse failed"}`,
        "parse_error",
        false,
        parseErr
      );
    }
  }

  async *stream(
    messages: AIMessage[],
    options: CompletionOptions = {}
  ): AsyncGenerator<string, TokenUsage, undefined> {
    this._throwIfAborted(options.signal);
    const model = resolveAnthropicModel(options.model);
    const { system, anthropicMessages } = mapAnthropicMessages(messages);
    const { signal, cleanup } = this._buildSignal(options.signal);

    let inputTokens = 0;
    let outputTokens = 0;

    try {
      const resp = await fetch(ANTHROPIC_API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
        },
        body: JSON.stringify({
          model,
          stream: true,
          max_tokens: options.maxOutputTokens ?? 8192,
          ...(options.temperature !== undefined ? { temperature: Math.min(1, Math.max(0, options.temperature)) } : {}),
          ...(system ? { system } : {}),
          messages: anthropicMessages,
        }),
        signal,
      });

      if (!resp.ok || !resp.body) {
        const errText = await resp.text().catch(() => resp.statusText);
        throw mapHttpError(resp.status || 502, errText);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        this._throwIfAborted(options.signal);
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payloadStr = line.slice(5).trim();
          if (!payloadStr || payloadStr === "[DONE]") continue;

          try {
            const evt = JSON.parse(payloadStr) as any;
            if (evt.type === "message_start" && evt.message?.usage) {
              inputTokens = Number(evt.message.usage.input_tokens || 0);
            } else if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta.text) {
              yield String(evt.delta.text);
            } else if (evt.type === "message_delta" && evt.usage) {
              outputTokens = Number(evt.usage.output_tokens || outputTokens);
            }
          } catch {
            // ignore malformed SSE comment/heartbeat line
          }
        }
      }

      return {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
    } catch (err: any) {
      if (err instanceof AIError) throw err;
      if (options.signal?.aborted) {
        throw new AIError("Request cancelled by caller.", "cancelled", false, err);
      }
      throw new AIError(err?.message || "Anthropic stream failed.", "network", true, err);
    } finally {
      cleanup();
    }
  }
}
