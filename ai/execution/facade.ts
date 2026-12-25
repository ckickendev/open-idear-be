import type { ExecutionResult } from "./types";
import { ExecutionPipeline } from "./pipeline";
import { MetricsMiddleware, TelemetryLoggingMiddleware, JsonSelfHealingMiddleware } from "./middleware";
import { aiConfigCenter, type AIConfigScope } from "../config";
import { policyRegistry } from "./policy";
import { ExecutionContextContainer } from "./context";
import { promptRegistry, PromptBuilder, type ValidatedPromptMetadata } from "../prompt";
import { BrandVoiceService, type BrandVoiceProfile } from "../brand-voice";
import { AIContextCollector, type AIContext } from "../context";
import { providerRegistry } from "../provider";
import { aiLogger } from "../telemetry";
import { aiFeatureRegistry, type AIFeatureId } from "../feature";
import { AIError, type AIMessage, type TokenUsage } from "../provider/types";
import { getModelFallbacks, getModelTimeoutMs, resolveModel, resolveProviderIdForModel } from "../config/models";
import { classifyAIError, executeWithRetryPolicy } from "./retryPolicy";
import { aiConcurrencyLimiter, type AIConcurrencyLimiter, type ConcurrencyPermit } from "./concurrencyLimiter";
import { ResumableText } from "./streamResume";
import type { ZodSchema } from "zod";
import { v4 as uuidv4 } from "uuid";

/** How often one broken stream may be continued, and the pause before each try. */
const MAX_STREAM_RESUMES = 4;
const STREAM_RESUME_DELAY_MS = 1_000;

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Standard client access point coordinating context mapping and pipeline execution.
 * Consolidates prompt loading, message parsing, validation retries, and telemetry metrics.
 */
export class ExecutionFacade {
  private readonly defaultPipeline = new ExecutionPipeline()
    .use(new MetricsMiddleware())
    .use(new JsonSelfHealingMiddleware())
    .use(new TelemetryLoggingMiddleware());

  /**
   * Retrieves the pre-configured baseline execution pipeline.
   */
  getPipeline(): ExecutionPipeline {
    return this.defaultPipeline;
  }

  /**
   * Primary entry point to execute requests with pre-configured policies and middlewares.
   */
  async execute<T = any>(params: {
    readonly scope: AIConfigScope;
    readonly promptName?: string;
    readonly promptVersion?: string;
    readonly input?: Record<string, any>;
    readonly messages?: AIMessage[];
    readonly context?: Partial<AIContext>;
    readonly responseFormat: "text" | "json";
    readonly defaultModel: string;
    readonly schema?: ZodSchema<T>;
    readonly modelOverride?: string;
    readonly temperatureOverride?: number;
    readonly maxTokensOverride?: number;
    readonly signal?: AbortSignal;
    readonly timeoutMsOverride?: number;
    readonly pipeline?: ExecutionPipeline;
    readonly tools?: string[];
    readonly featureId?: AIFeatureId | string;
    readonly userId?: string;
    readonly brandVoice?: Partial<BrandVoiceProfile>;
    readonly brandVoiceId?: string;
  }): Promise<ExecutionResult<T>> {
    const resolvedScope: AIConfigScope =
      params.scope ||
      (typeof params.featureId === "string" && params.featureId.includes("content_studio")
        ? "content_studio"
        : "editor");
    const config = aiConfigCenter.get(resolvedScope);
    const policy = policyRegistry.get(resolvedScope);

    // Resolve explicit BrandVoice ONLY when caller explicitly supplies brandVoice or brandVoiceId
    const explicitBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: params.userId,
      brandVoice: params.brandVoice,
      brandVoiceId: params.brandVoiceId,
    });
    const brandVoiceInstructions = explicitBrandVoice
      ? BrandVoiceService.formatPromptInstructions(explicitBrandVoice)
      : "";

    let messages: AIMessage[];
    let promptVersion = params.promptVersion || "";
    let validatedMeta: ValidatedPromptMetadata = {};

    if (params.promptName) {
      promptVersion = params.promptVersion || promptRegistry.getActiveVersion(params.promptName);
      const promptDef = await promptRegistry.get(params.promptName, promptVersion);

      validatedMeta = promptRegistry.validateMetadata(promptDef);
      const hasNamedTemplate = Boolean(promptDef.name);
      const validatedVars = hasNamedTemplate
        ? promptRegistry.validateVariables(promptDef, params.input || {})
        : (params.input || {});

      const contextObj = new AIContextCollector()
        .fromObject(params.context || {})
        .build();
      const contextMarkdown = AIContextCollector.formatToMarkdown(contextObj);

      const builder = new PromptBuilder()
        .role(promptDef.system || "You are a helpful AI assistant.")
        .context(contextMarkdown)
        .userInput(promptDef.user);

      if (validatedMeta.constraints) {
        builder.constraint(validatedMeta.constraints);
      }
      if (brandVoiceInstructions) {
        builder.constraint(brandVoiceInstructions);
      }

      const { system, user } = builder.build(validatedVars, {
        strict: hasNamedTemplate,
        rejectDoubleBraces: hasNamedTemplate,
      });
      messages = [
        { role: "system" as const, content: system },
        { role: "user" as const, content: user },
      ];
    } else if (params.messages) {
      if (brandVoiceInstructions) {
        const hasSystem = params.messages.some((m) => m.role === "system");
        messages = hasSystem
          ? params.messages.map((m) =>
              m.role === "system" && typeof m.content === "string"
                ? { ...m, content: `${m.content}\n\n${brandVoiceInstructions}` }
                : m
            )
          : [{ role: "system" as const, content: brandVoiceInstructions }, ...params.messages];
      } else {
        messages = params.messages;
      }
    } else {
      throw new Error("Either promptName or messages must be provided to execute.");
    }

    const resolvedModel = params.modelOverride || config.model || params.defaultModel;

    // Policy Validation: Check allowed models
    const isModelAllowed = policy.allowedModels.some(
      (m) => m === resolvedModel || resolvedModel.startsWith(m)
    );
    if (!isModelAllowed) {
      throw new Error(
        `[PolicyViolation] Model "${resolvedModel}" is not allowed by policy "${policy.name}". ` +
        `Allowed models: ${policy.allowedModels.join(", ")}`
      );
    }

    // Policy Validation: Streaming restriction checks
    if (params.responseFormat === "json" && !policy.allowStreaming && config.stream) {
      throw new Error(`[PolicyViolation] Streaming is disabled by policy "${policy.name}" for scope "${params.scope}".`);
    }

    // Precedence: explicit caller override -> validated prompt frontmatter -> policy -> config default
    const resolvedTemperature =
      params.temperatureOverride !== undefined
        ? params.temperatureOverride
        : validatedMeta.temperature !== undefined
          ? validatedMeta.temperature
          : policy.temperatureOverride !== undefined
            ? policy.temperatureOverride
            : config.temperature;

    const resolvedMaxTokens =
      params.maxTokensOverride !== undefined
        ? params.maxTokensOverride
        : validatedMeta.maxTokens !== undefined
          ? validatedMeta.maxTokens
          : config.maxTokens;

    // Resolve feature metadata if featureId is provided
    const featureDef = params.featureId ? aiFeatureRegistry.find(params.featureId) : undefined;
    const resolvedFeatureId = featureDef?.id || params.featureId;
    const resolvedTelemetryKey = featureDef?.telemetryKey;

    const context = new ExecutionContextContainer({
      id: uuidv4(),
      scope: params.scope,
      promptName: params.promptName || "custom",
      promptVersion,
      input: params.input || {},
      messages,
      ...(params.schema !== undefined && { schema: params.schema }),
      startTime: Date.now(),
      tools: params.tools,
      ...(resolvedFeatureId && { featureId: resolvedFeatureId }),
      ...(resolvedTelemetryKey && { telemetryKey: resolvedTelemetryKey }),
      ...(params.userId && { userId: params.userId }),
    });

    if (params.userId) {
      context.user = { id: params.userId };
    }


    context.responseFormat = params.responseFormat;
    context.model = resolvedModel;
    context.temperature = resolvedTemperature;
    context.maxOutputTokens = resolvedMaxTokens;
    context.signal = params.signal;
    context.policy = policy;

    const runner = params.pipeline || this.defaultPipeline;
    return await runner.run<T>(context);
  }

  /**
   * Executes requests as a stream, yielding string chunks.
   * - Applies timeout and AbortSignal cancellation controls.
   * - Allows bounded pre-first-token retry (max 2 attempts) and at most 1 eligible
   *   model failover BEFORE any content is delivered to the client.
   * - NEVER retries or fails over after the first token has been yielded (zero duplicate tokens).
   * - Cleans up timers, abort listeners, and underlying generator in finally.
   */
  async *executeStream(params: {
    readonly scope: AIConfigScope;
    readonly promptName: string;
    readonly promptVersion?: string;
    readonly input: Record<string, any>;
    readonly context?: Partial<AIContext>;
    readonly defaultModel: string;
    readonly modelOverride?: string;
    readonly temperatureOverride?: number;
    readonly maxTokensOverride?: number;
    readonly timeoutMsOverride?: number;
    readonly signal?: AbortSignal;
    readonly featureId?: AIFeatureId | string;
    readonly userId?: string;
    readonly brandVoice?: Partial<BrandVoiceProfile>;
    readonly brandVoiceId?: string;
    readonly concurrencyLimiter?: AIConcurrencyLimiter;
    /**
     * For Markdown text: when the provider breaks off after the first token, continue
     * from the last finished block instead of failing. Text then arrives block by block.
     */
    readonly resumeOnBreak?: boolean;
  }): AsyncGenerator<string, TokenUsage, undefined> {
    const executionId = uuidv4();
    const config = aiConfigCenter.get(params.scope);
    const policy = policyRegistry.get(params.scope);
    const provider = providerRegistry.getDefault();
    const startTime = Date.now();

    if (params.signal?.aborted) {
      throw new AIError("Stream cancelled by caller.", "cancelled", false, params.signal.reason);
    }

    const featureDef = params.featureId ? aiFeatureRegistry.find(params.featureId) : undefined;
    const resolvedFeatureId = featureDef?.id || params.featureId;
    const resolvedTelemetryKey = featureDef?.telemetryKey;

    const explicitBrandVoice = await BrandVoiceService.resolveExplicitBrandVoice({
      userId: params.userId,
      brandVoice: params.brandVoice,
      brandVoiceId: params.brandVoiceId,
    });
    const brandVoiceInstructions = explicitBrandVoice
      ? BrandVoiceService.formatPromptInstructions(explicitBrandVoice)
      : "";

    const promptVersion = params.promptVersion || promptRegistry.getActiveVersion(params.promptName);
    const promptDef = await promptRegistry.get(params.promptName, promptVersion);

    const validatedMeta = promptRegistry.validateMetadata(promptDef);
    const hasNamedTemplate = Boolean(promptDef.name);
    const validatedVars = hasNamedTemplate
      ? promptRegistry.validateVariables(promptDef, params.input || {})
      : (params.input || {});

    const contextObj = new AIContextCollector()
      .fromObject(params.context || {})
      .build();
    const contextMarkdown = AIContextCollector.formatToMarkdown(contextObj);

    const builder = new PromptBuilder()
      .role(promptDef.system || "You are a helpful AI assistant.")
      .context(contextMarkdown)
      .userInput(promptDef.user);

    if (validatedMeta.constraints) {
      builder.constraint(validatedMeta.constraints);
    }
    if (brandVoiceInstructions) {
      builder.constraint(brandVoiceInstructions);
    }

    const { system, user } = builder.build(validatedVars, {
      strict: hasNamedTemplate,
      rejectDoubleBraces: hasNamedTemplate,
    });
    const messages: AIMessage[] = [
      { role: "system" as const, content: system },
      { role: "user" as const, content: user },
    ];

    const primaryModel = resolveModel(params.modelOverride || config.model || params.defaultModel);
    const streamTimeoutMs =
      params.timeoutMsOverride ?? getModelTimeoutMs(primaryModel, policy.timeoutMs ?? 120_000);
    const resolvedTemperature =
      params.temperatureOverride !== undefined
        ? params.temperatureOverride
        : validatedMeta.temperature !== undefined
          ? validatedMeta.temperature
          : policy.temperatureOverride !== undefined
            ? policy.temperatureOverride
            : config.temperature;
    const resolvedMaxTokens =
      params.maxTokensOverride !== undefined
        ? params.maxTokensOverride
        : validatedMeta.maxTokens !== undefined
          ? validatedMeta.maxTokens
          : config.maxTokens;

    const baseOptions = {
      ...(resolvedTemperature !== undefined ? { temperature: resolvedTemperature } : {}),
      ...(resolvedMaxTokens !== undefined ? { maxOutputTokens: resolvedMaxTokens } : {}),
      ...(policy.thinkingLevel !== undefined ? { thinkingLevel: policy.thinkingLevel } : {}),
    };

    // Acquire streaming concurrency permit right before entering try/finally
    // so prompt-loading errors can NEVER leak a permit.
    const limiter = params.concurrencyLimiter ?? aiConcurrencyLimiter;
    const streamPermit: ConcurrencyPermit = limiter.acquire({
      userId: params.userId,
      workload: "ai_stream",
      signal: params.signal,
    });

    const streamController = new AbortController();
    const onCallerAbort = () => {
      // Release the user's concurrency slot immediately on disconnect so rapid
      // retries are never blocked by a stuck upstream fetch/iterator teardown.
      streamPermit.release();
      streamController.abort(params.signal?.reason);
    };
    let timeoutTriggered = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let activeModel = primaryModel;
    let activeIterator: AsyncGenerator<string, TokenUsage, undefined> | undefined;
    let totalText = "";
    let usage: TokenUsage | undefined;
    let hasYieldedToken = false;

    const openAndPullFirst = async (
      modelId: string,
      signal: AbortSignal,
      streamMessages: AIMessage[] = messages
    ): Promise<{
      iterator: AsyncGenerator<string, TokenUsage, undefined>;
      firstStep: IteratorResult<string, TokenUsage>;
    }> => {
      const preferredId = resolveProviderIdForModel(modelId);
      const activeProvider =
        preferredId && providerRegistry.list().includes(preferredId)
          ? providerRegistry.get(preferredId)
          : provider;
      const iter = activeProvider.stream(streamMessages, {
        ...baseOptions,
        model: modelId,
        signal,
      });
      try {
        const firstStep = await iter.next();
        return { iterator: iter, firstStep };
      } catch (err) {
        try {
          await iter.return?.(undefined as any);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    };

    try {
      if (params.signal) {
        if (params.signal.aborted) {
          throw new AIError("Stream cancelled by caller.", "cancelled", false, params.signal.reason);
        }
        params.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      timeoutHandle = setTimeout(() => {
        timeoutTriggered = true;
        streamController.abort(new Error(`AI stream timed out after ${streamTimeoutMs}ms.`));
      }, streamTimeoutMs);
      // Phase 1: Pre-first-token connect (bounded retry + up to 2 eligible model failovers)
      let opened: {
        iterator: AsyncGenerator<string, TokenUsage, undefined>;
        firstStep: IteratorResult<string, TokenUsage>;
      } | undefined;

      const isPreTokenFailoverEligible = (
        err: unknown,
        classified: ReturnType<typeof classifyAIError>
      ): boolean => {
        if (classified.failoverEligible) return true;
        if (classified.category === "network" || classified.category === "timeout") return true;
        const msg = String((err as any)?.message || "").toLowerCase();
        return msg.includes("failed to parse stream");
      };

      try {
        const retryRes = await executeWithRetryPolicy(
          () => openAndPullFirst(primaryModel, streamController.signal),
          {
            maxAttempts: 2,
            initialDelayMs: 500,
            maxDelayMs: 5_000,
            maxTotalDurationMs: Math.min(30_000, streamTimeoutMs),
            signal: streamController.signal,
            concurrency: { skip: true }, // streamPermit already acquired for full stream lifetime
            metadata: {
              executionId,
              featureId: resolvedFeatureId,
              provider: provider.id,
              model: primaryModel,
              operation: `${params.promptName}:stream_connect`,
            },
          }
        );
        opened = retryRes.value;
      } catch (connectErr: any) {
        let lastErr: any = connectErr;
        let lastModel = primaryModel;
        const fallbackModels = getModelFallbacks(primaryModel)
          .filter((m) => m !== primaryModel)
          .slice(0, 2);

        for (const fallbackModel of fallbackModels) {
          const classified = classifyAIError(lastErr);
          if (!isPreTokenFailoverEligible(lastErr, classified) || streamController.signal.aborted) {
            break;
          }

          activeModel = fallbackModel;
          console.warn(
            `[AIRetryPolicy] ${JSON.stringify({
              executionId,
              featureId: resolvedFeatureId,
              provider: provider.id,
              failoverFrom: lastModel,
              failoverTo: fallbackModel,
              reason: classified.reason,
              status: "failover",
            })}`
          );

          try {
            opened = await openAndPullFirst(fallbackModel, streamController.signal);
            break;
          } catch (fallbackErr: any) {
            lastErr = fallbackErr;
            lastModel = fallbackModel;
          }
        }

        if (!opened) {
          throw lastErr;
        }
      }

      activeIterator = opened.iterator;
      let step = opened.firstStep;

      const resumable = params.resumeOnBreak ? new ResumableText() : undefined;
      let resumesLeft = MAX_STREAM_RESUMES;
      const brokenModels = new Set<string>();

      /** Continues a broken stream: on the same model after its first break, otherwise on another one. */
      const resumeAfter = async (breakErr: unknown): Promise<NonNullable<typeof opened>> => {
        const canResume = resumable && isPreTokenFailoverEligible(breakErr, classifyAIError(breakErr));
        if (!canResume) throw breakErr;

        const brokenModel = activeModel;
        const others = getModelFallbacks(primaryModel).filter((m) => m !== brokenModel);
        const candidates = brokenModels.has(brokenModel) ? [...others, brokenModel] : [brokenModel, ...others];
        brokenModels.add(brokenModel);
        for (const candidate of candidates) {
          if (resumesLeft <= 0 || streamController.signal.aborted) break;
          resumesLeft--;
          console.warn(
            `[AIRetryPolicy] ${JSON.stringify({
              executionId,
              featureId: resolvedFeatureId,
              model: candidate,
              reason: classifyAIError(breakErr).reason,
              status: "stream_resume",
            })}`
          );
          await waitUnlessAborted(STREAM_RESUME_DELAY_MS, streamController.signal);
          if (streamController.signal.aborted) break;
          try {
            const next = await openAndPullFirst(candidate, streamController.signal, resumable.resume(messages));
            activeModel = candidate;
            return next;
          } catch (resumeErr) {
            console.warn(`[AIRetryPolicy] Could not resume on ${candidate}: ${classifyAIError(resumeErr).reason}`);
          }
        }
        throw breakErr;
      };

      // Phase 2: Token delivery — after the first token a broken stream is never restarted.
      // It fails, or with `resumeOnBreak` it continues after the last delivered block.
      while (true) {
        if (step.done) {
          usage = step.value as TokenUsage;
          const rest = resumable?.flush();
          if (rest) {
            totalText += rest;
            yield rest;
          }
          break;
        }
        if (streamController.signal.aborted) {
          throw timeoutTriggered
            ? new AIError(`AI stream timed out after ${streamTimeoutMs}ms.`, "timeout", false)
            : new AIError("Stream cancelled by caller.", "cancelled", false, streamController.signal.reason);
        }
        const text = resumable ? resumable.push(step.value) : step.value;
        if (text) {
          hasYieldedToken = true;
          totalText += text;
          yield text;
        }
        if (streamController.signal.aborted) {
          throw timeoutTriggered
            ? new AIError(`AI stream timed out after ${streamTimeoutMs}ms.`, "timeout", false)
            : new AIError("Stream cancelled by caller.", "cancelled", false, streamController.signal.reason);
        }
        try {
          step = await activeIterator.next();
        } catch (breakErr) {
          const resumed = await resumeAfter(breakErr);
          activeIterator = resumed.iterator;
          step = resumed.firstStep;
        }
      }

      await aiLogger.log({
        providerId: provider.id,
        model: activeModel,
        prompt: { system, messages: [{ role: "user", content: user }] },
        durationMs: Date.now() - startTime,
        response: totalText,
        ...(usage !== undefined && { usage }),
        ...(resolvedFeatureId && { featureId: resolvedFeatureId }),
        ...(resolvedTelemetryKey && { telemetryKey: resolvedTelemetryKey }),
        ...(params.userId && { userId: params.userId }),
        promptName: params.promptName,
        promptVersion,
      });

      return usage!;
    } catch (err: any) {
      // Release permit immediately on error before async telemetry logging
      streamPermit.release();

      const finalErr =
        timeoutTriggered && !params.signal?.aborted
          ? new AIError(`AI stream timed out after ${streamTimeoutMs}ms.`, "timeout", !hasYieldedToken, err)
          : err;

      await aiLogger.log({
        providerId: provider.id,
        model: activeModel,
        prompt: { system, messages: [{ role: "user", content: user }] },
        durationMs: Date.now() - startTime,
        error: finalErr,
        ...(resolvedFeatureId && { featureId: resolvedFeatureId }),
        ...(resolvedTelemetryKey && { telemetryKey: resolvedTelemetryKey }),
        ...(params.userId && { userId: params.userId }),
        promptName: params.promptName,
        promptVersion,
      });

      throw finalErr;
    } finally {
      // Release permit first (idempotent) so hung iterator teardown can never hold a user slot
      streamPermit.release();
      if (timeoutHandle) clearTimeout(timeoutHandle);
      params.signal?.removeEventListener("abort", onCallerAbort);
      if (activeIterator) {
        try {
          await activeIterator.return?.(undefined as any);
        } catch {
          // ignore generator close error
        }
      }
    }
  }

}

export const aiExecutionFacade = new ExecutionFacade();
