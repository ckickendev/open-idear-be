// =============================================================================
//  AI AGENT — TYPES
//  ai/agent/types.ts
//
//  Design Decisions:
//  - Defines options and execution output shape for the Agent layer.
//  - Keeps the types decoupled from specific workflow step executors to maintain
//    clean dependency boundaries.
// =============================================================================

import type { AIContext } from "../context";
import type { TokenUsage } from "../provider/types";
import type { BrandVoiceProfile } from "../brand-voice";

/**
 * Options configuration for a single Agent run execution.
 */
export interface AgentOptions {
  /** Override the active prompt version configured in the registry */
  readonly promptVersionOverride?: string;
  /** Override default model alias (e.g. "quality" instead of "fast") */
  readonly modelOverride?: string;
  /** Override default temperature */
  readonly temperatureOverride?: number;
  /** Override default max output tokens */
  readonly maxTokensOverride?: number;
  /** Context parameters (Language, Audience, Tone, etc.) */
  readonly context?: Partial<AIContext>;
  /** Called when the chosen model has no quota left and another one takes over */
  readonly onModelFallback?: (model: string) => void;
  /** Streaming Markdown only: continue after the last finished block when the provider breaks off */
  readonly resumeOnBreak?: boolean;
  /** Optional AbortSignal for cooperative cancellation */
  readonly signal?: AbortSignal;
  /** Verified authenticated userId for rate/concurrency/ownership checks */
  readonly userId?: string;
  /** Explicitly selected inline BrandVoice profile (never auto-defaulted) */
  readonly brandVoice?: Partial<BrandVoiceProfile>;
  /** Explicitly selected saved BrandVoice profile ID (verified for ownership) */
  readonly brandVoiceId?: string;
  /** Registered AI feature identifier for telemetry and policy resolution */
  readonly featureId?: string;
  /** Per-invocation correlation ID */
  readonly requestId?: string;
  /** Target article/post ID when operating on an existing draft */
  readonly articleId?: string;
  /** Optional workflow correlation ID */
  readonly workflowId?: string;
}

/**
 * Clean result container returned by any Agent run execution.
 */
export interface AgentResult<T = any> {
  readonly success: boolean;
  /** The final output data (parsed JSON or raw text string) */
  readonly data: T;
  /** Total token usage reported by the provider */
  readonly tokenUsage?: TokenUsage;
  /** Total execution time of the provider call in milliseconds */
  readonly executionTimeMs: number;
  /** Estimated cost of the request in USD */
  readonly estimatedCost: number;
  /** Prompt metadata for observability */
  readonly promptName?: string;
  readonly promptVersion?: string;
  readonly requestId?: string;
}
