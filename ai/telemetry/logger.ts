// =============================================================================
//  AI TELEMETRY — LOGGER
//  ai/telemetry/logger.ts
//
//  Design Decisions:
//  - ConsoleAILogSink provides colorized/styled text output for development.
//  - FileAILogSink writes structured JSON logs to disk for backup/auditing.
//  - TelemetryLogger aggregates multiple sinks, letting the server log to
//    both console and a database/external APM simultaneously.
//  - Single unified `log()` method — no more split between log/logPlatform.
//  - Every logger execution is safely wrapped. A failure in logging must never
//    bubble up and crash the host application.
// =============================================================================

import * as fs from "fs/promises";
import * as path from "path";
import { v4 as uuidv4 } from "uuid";
import type { AILogEntry, AILogSink, TelemetryLogParams, LoggedError } from "./types";
import { calculateCost } from "./costCalculator";

// =============================================================================
//  CONSOLE LOG SINK
// =============================================================================

export class ConsoleAILogSink implements AILogSink {
  readonly name = "console";

  async log(entry: AILogEntry): Promise<void> {
    const timestamp = entry.timestamp.toISOString();
    const status = entry.success ? "SUCCESS" : "FAILED";
    const duration = `${entry.executionTimeMs}ms`;
    const cost = entry.estimatedCost ? `$${entry.estimatedCost.toFixed(6)}` : "$0.000000";
    const featureTag = entry.featureId ? ` [Feature: ${entry.featureId}]` : "";

    console.log(`[AI LOG] [${timestamp}] [${status}] [${entry.providerId}/${entry.model}]${featureTag} [Time: ${duration}] [Cost: ${cost}]`);


    if (entry.error) {
      console.error(`  - Error [${entry.error.code || "unknown"}]: ${entry.error.message}`);
    } else {
      console.log(`  - Input:  ${entry.prompt.messages.length} messages`);
      console.log(`  - Output: ${entry.responseLength || 0} chars`);
    }
  }
}

// =============================================================================
//  FILE LOG SINK
// =============================================================================

export class FileAILogSink implements AILogSink {
  readonly name = "file";
  private readonly filePath: string;
  private readonly maxBytes: number;

  constructor(filePath?: string, maxBytes: number = 10 * 1024 * 1024) {
    const defaultDir = process.env.LOG_DIR
      ? path.resolve(process.env.LOG_DIR)
      : path.resolve(__dirname, "../../logs");
    this.filePath = filePath || path.join(defaultDir, "ai.log");
    this.maxBytes = maxBytes;
  }

  async log(entry: AILogEntry): Promise<void> {
    try {
      const dir = path.dirname(this.filePath);
      await fs.mkdir(dir, { recursive: true });

      // Lightweight size-based single backup rotation to prevent unbounded disk/OOM growth
      try {
        const stat = await fs.stat(this.filePath);
        if (stat.size >= this.maxBytes) {
          await fs.rename(this.filePath, `${this.filePath}.1`);
        }
      } catch (statErr: any) {
        if (statErr?.code !== "ENOENT") {
          console.warn(`[FileAILogSink] Rotation check warning: ${statErr.message}`);
        }
      }

      const logLine = JSON.stringify(entry) + "\n";
      await fs.appendFile(this.filePath, logLine, "utf-8");
    } catch (err) {
      // Fail silently to prevent crashing the host process
      console.error(`[FileAILogSink] Failed to write log line:`, err instanceof Error ? err.message : String(err));
    }
  }
}

// =============================================================================
//  TELEMETRY LOGGER (COORDINATOR)
// =============================================================================

export class TelemetryLogger {
  private readonly sinks = new Map<string, AILogSink>();

  /**
   * Add a logging output sink.
   */
  register(sink: AILogSink): this {
    this.sinks.set(sink.name, sink);
    return this;
  }

  /**
   * Log an AI execution event.
   * Compiles the entry, calculates costs, serializes errors, and forwards
   * the structured entry to all registered sinks concurrently.
   */
  async log(params: TelemetryLogParams): Promise<AILogEntry> {
    const loggedError = this.serializeError(params.error);
    const estimatedCost = calculateCost(params.model, params.usage);

    const entry: AILogEntry = {
      id: uuidv4(),
      timestamp: new Date(),
      providerId: params.providerId,
      model: params.model,
      prompt: params.prompt,
      executionTimeMs: params.durationMs,
      success: !params.error,
      ...(params.response !== undefined && {
        response: params.response,
        responseLength: params.response.length,
      }),
      ...(params.usage && { tokenUsage: params.usage }),
      estimatedCost,
      ...(loggedError && { error: loggedError }),
      ...(params.userId && { userId: params.userId }),
      ...(params.featureId && { featureId: params.featureId }),
      ...(params.telemetryKey && { telemetryKey: params.telemetryKey }),

      ...(params.promptName && { promptName: params.promptName }),
      ...(params.promptVersion && { promptVersion: params.promptVersion }),
      ...(params.retryCount !== undefined && { retryCount: params.retryCount }),
      ...(params.validationErrors && { validationErrors: params.validationErrors }),
      ...(params.streamingDurationMs !== undefined && { streamingDurationMs: params.streamingDurationMs }),
    };


    await this.forwardToSinks(entry);
    return entry;
  }

  /**
   * Serializes an error into a flat, JSON-safe structure without leaking raw HTTP/Axios configs or query secrets.
   */
  private serializeError(error: unknown): LoggedError | undefined {
    if (!error) return undefined;
    const errObj = error as any;
    const redact = (val: string) =>
      val
        .replace(/(mongodb(?:\+srv)?:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@")
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"']+/gi, "$1[REDACTED]")
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
        .replace(/((?:x-goog-api-key|AccessKey|Authorization)["']?\s*[:=]\s*["']?)[^"',\s}\]]+/gi, "$1[REDACTED]");

    const message = redact(String(errObj.message || error || "Unknown error"));
    const redactedStack =
      typeof errObj.stack === "string" ? redact(errObj.stack) : undefined;

    return {
      message,
      ...(errObj.code !== undefined ? { code: String(errObj.code) } : {}),
      ...(redactedStack !== undefined ? { stack: redactedStack } : {}),
    };
  }

  /**
   * Forwards a log entry to all registered sinks concurrently.
   * Failures in individual sinks are caught and logged to stderr without dumping raw objects.
   */
  private async forwardToSinks(entry: AILogEntry): Promise<void> {
    const promises = Array.from(this.sinks.values()).map(async (sink) => {
      try {
        await sink.log(entry);
      } catch (err) {
        const safe = this.serializeError(err);
        console.error(`[TelemetryLogger] Sink "${sink.name}" failed: ${safe?.message || "Unknown error"}`);
      }
    });
    await Promise.all(promises);
  }

  /**
   * Compatibility adapter for callers using the legacy/pass logRequest schema.
   */
  async logRequest(params: {
    requestId?: string;
    timestamp?: string;
    userId?: string;
    featureId?: string;
    providerId?: string;
    model?: string;
    prompt?: string | { messages?: any[] };
    response?: string;
    tokens?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    durationMs?: number;
    status?: string;
    error?: { code?: string; message?: string } | null;
  }): Promise<void> {
    try {
      const messages = typeof params.prompt === "string"
        ? [{ role: "user" as const, content: params.prompt }]
        : Array.isArray(params.prompt?.messages)
        ? params.prompt.messages
        : [{ role: "user" as const, content: String(params.prompt || "") }];

      const logPayload: any = {
        providerId: params.providerId || "default",
        model: params.model || "gemini-2.5-flash",
        prompt: { messages },
        durationMs: params.durationMs || 0,
      };

      if (params.response !== undefined) {
        logPayload.response = params.response;
      }
      if (params.tokens) {
        logPayload.usage = {
          promptTokens: params.tokens.promptTokens || 0,
          completionTokens: params.tokens.completionTokens || 0,
          totalTokens: params.tokens.totalTokens || 0,
        };
      }
      if (params.error) {
        logPayload.error = new Error(params.error.message || "Unknown error");
      }
      if (params.featureId) {
        logPayload.promptName = params.featureId;
      }

      await this.log(logPayload as TelemetryLogParams);
    } catch (err) {
      // Telemetry must never crash the caller
      const safe = this.serializeError(err);
      console.error(`[TelemetryLogger] logRequest adapter error: ${safe?.message || "Unknown error"}`);
    }
  }
}

import { mongoAIUsageSink } from "../usage/sink/mongoAIUsage.sink";

// Export default instance configured with Console, File, and MongoDB AI Usage sinks
export const aiLogger = new TelemetryLogger()
  .register(new ConsoleAILogSink())
  .register(new FileAILogSink())
  .register(mongoAIUsageSink);

