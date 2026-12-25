import type { ExecutionContext, ExecutionResult, ExecutionMiddleware, ExecutionStage } from "./types";
import { aiRuntime } from "../runtime";
import { providerRegistry } from "../provider";
import { getModelFallbacks, resolveModel, getModelTimeoutMs } from "../config/models";
import { classifyAIError, executeWithRetryPolicy } from "./retryPolicy";

/**
 * Pluggable pipeline runner orchestrating the Onion-style execution stage sequence.
 */
export class ExecutionPipeline {
  private readonly middlewares: ExecutionMiddleware[] = [];
  private readonly stages: ExecutionStage[] = [];

  constructor() {
    this.initDefaultStages();
  }

  /**
   * Register a middleware interceptor in the execution pipeline.
   */
  use(middleware: ExecutionMiddleware): this {
    this.middlewares.push(middleware);
    return this;
  }

  /**
   * Register a pluggable execution stage.
   */
  useStage(stage: ExecutionStage): this {
    this.stages.push(stage);
    return this;
  }

  /**
   * Clears all registered stages, allowing custom ordering.
   */
  clearStages(): this {
    this.stages.length = 0;
    return this;
  }

  /**
   * Run the pipeline from context generation down to provider completion.
   */
  async run<T = any>(context: ExecutionContext): Promise<ExecutionResult<T>> {
    let index = 0;

    const dispatch = async (): Promise<void> => {
      if (index >= this.stages.length) {
        return;
      }
      const stage = this.stages[index++];
      await stage.execute(context, dispatch);
    };

    try {
      await dispatch();
      const success = !context.error && context.parsedResponse !== undefined;
      return this.assembleResult<T>(context, success);
    } catch (err: any) {
      context.error = err;
      return this.assembleResult<T>(context, false);
    }
  }

  /**
   * Initializes standard baseline pipeline stages.
   */
  private initDefaultStages(): void {
    // Stage 1: Run pre-execution middlewares (e.g. Cache check, Input Guardrails)
    this.useStage({
      name: "PreMiddlewareStage",
      execute: async (context, next) => {
        for (const middleware of this.middlewares) {
          if (middleware.before) {
            await middleware.before(context);
            // Support middleware short-circuiting (e.g. Cache hit)
            if (context.parsedResponse !== undefined) {
              return;
            }
          }
        }
        await next();
      }
    });

    // Stage 2: Execute LLM runtime request under the single authoritative retry + failover policy
    this.useStage({
      name: "RuntimeExecutionStage",
      execute: async (context, next) => {
        const policy = context.policy;
        const primaryProviderId = providerRegistry.getDefault().id;
        context.providerId = primaryProviderId;

        const runSingleModelCall = async (modelToUse: string, signal?: AbortSignal) => {
          const runtimeOptions = {
            model: modelToUse,
            ...(context.temperature !== undefined && { temperature: context.temperature }),
            ...(context.maxOutputTokens !== undefined && { maxOutputTokens: context.maxOutputTokens }),
            ...(signal !== undefined && { signal }),
            ...(policy.thinkingLevel !== undefined && { thinkingLevel: policy.thinkingLevel }),
            timeoutMs: getModelTimeoutMs(modelToUse, policy.timeoutMs),
          };

          return await aiRuntime.executeRequest<any>(
            context.messages,
            context.responseFormat,
            {
              ...runtimeOptions,
              ...(context.schema !== undefined && { schema: context.schema }),
            }
          );
        };

        try {
          const primaryModel = resolveModel(context.model);
          const primaryTimeoutMs = getModelTimeoutMs(primaryModel, policy.timeoutMs);
          let result: { data: any; text: string; usage?: any };

          try {
            const retryResult = await executeWithRetryPolicy(
              ({ signal }) => runSingleModelCall(primaryModel, signal),
              {
                maxAttempts: policy.maxAttempts,
                initialDelayMs: policy.initialDelayMs,
                backoffMultiplier: policy.backoffMultiplier,
                attemptTimeoutMs: primaryTimeoutMs,
                maxTotalDurationMs: Math.max(primaryTimeoutMs, primaryTimeoutMs * policy.maxAttempts),
                signal: context.signal,
                concurrency: {
                  userId: context.userId || context.user?.id,
                  workload: "ai_text",
                },
                metadata: {
                  executionId: context.id,
                  featureId: context.featureId,
                  provider: primaryProviderId,
                  model: primaryModel,
                  operation: context.promptName,
                },
              }
            );
            context.retryCount = retryResult.retryCount;
            result = retryResult.value;
          } catch (primaryErr: any) {
            const classified = classifyAIError(primaryErr);
            const fallbackModels = getModelFallbacks(primaryModel).filter((m) => m !== primaryModel);
            const fallbackModel = fallbackModels[0];

            // Bounded failover: at most 1 alternate model attempt, ONLY on failover-eligible errors
            if (classified.failoverEligible && fallbackModel && !context.signal?.aborted) {
              console.warn(
                `[AIRetryPolicy] ${JSON.stringify({
                  executionId: context.id,
                  featureId: context.featureId,
                  provider: primaryProviderId,
                  failoverFrom: primaryModel,
                  failoverTo: fallbackModel,
                  reason: classified.reason,
                  status: "failover",
                })}`
              );
              const failoverResult = await executeWithRetryPolicy(
                ({ signal }) => runSingleModelCall(fallbackModel, signal),
                {
                  maxAttempts: 1,
                  attemptTimeoutMs: getModelTimeoutMs(fallbackModel, policy.timeoutMs),
                  maxTotalDurationMs: getModelTimeoutMs(fallbackModel, policy.timeoutMs),
                  signal: context.signal,
                  concurrency: {
                    userId: context.userId || context.user?.id,
                    workload: "ai_text",
                  },
                  metadata: {
                    executionId: context.id,
                    featureId: context.featureId,
                    provider: primaryProviderId,
                    model: fallbackModel,
                    operation: `${context.promptName}:failover`,
                  },
                }
              );
              context.model = fallbackModel;
              context.retryCount += 1;
              context.metadata.failoverModel = fallbackModel;
              context.metadata.failoverReason = classified.reason;
              result = failoverResult.value;
            } else {
              throw primaryErr;
            }
          }

          context.parsedResponse = result.data;
          context.rawResponse = result.text;
          context.tokenUsage = result.usage;
          context.error = undefined;

          await next();
        } catch (err: any) {
          context.error = err;

          // Attempt controlled self-healing via error middlewares (e.g. JsonSelfHealingMiddleware: max 1 repair)
          let healed = false;
          for (const middleware of this.middlewares) {
            if (middleware.onError) {
              const isHealed = await middleware.onError(context, err);
              if (isHealed) {
                healed = true;
                break;
              }
            }
          }

          if (healed && context.error === undefined) {
            await next();
          }
        }
      }
    });

    // Stage 3: Run post-execution middlewares (e.g. Telemetry collection, Caching insertion)
    this.useStage({
      name: "PostMiddlewareStage",
      execute: async (context, next) => {
        for (const middleware of this.middlewares) {
          if (middleware.after) {
            await middleware.after(context);
          }
        }
        await next();
      }
    });
  }

  /**
   * Helper to format context states into a single ExecutionResult.
   */
  private assembleResult<T>(context: ExecutionContext, success: boolean): ExecutionResult<T> {
    const elapsed = Date.now() - context.startTime;
    return {
      success,
      content: context.rawResponse,
      data: context.parsedResponse as T,
      ...(context.tokenUsage !== undefined && { tokenUsage: context.tokenUsage }),
      executionTimeMs: elapsed,
      retryCount: context.retryCount,
      warnings: context.warnings,
      estimatedCost: context.estimatedCost || 0,
      providerId: context.providerId,
      promptVersion: context.promptVersion,
      metadata: context.metadata,
      ...(context.error !== undefined && { error: context.error }),
    };
  }
}
