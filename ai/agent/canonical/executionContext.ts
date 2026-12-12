// =============================================================================
//  CANONICAL AGENT EXECUTION CONTEXT (Sprint 3 WP5.1A)
//  ai/agent/canonical/executionContext.ts
//
//  Single, validated, per-invocation execution context shared by every agent
//  boundary (Planner, Outline, Writer, Publisher, PublishTask).
//
//  Invariants:
//  - Created once per request/job and passed by value; never stored on shared
//    agent instances and never kept in a global mutable store.
//  - `userId` comes ONLY from the verified authenticated backend identity
//    (`req.userInfo._id` or a trusted worker record). Payload fields such as
//    `body.userId` are never accepted as identity.
//  - BrandVoice is applied ONLY when explicitly selected (`brandVoice` /
//    `brandVoiceId`). Ownership is validated downstream by
//    `BrandVoiceService.resolveExplicitBrandVoice` inside ExecutionFacade.
//    No default BrandVoice is ever injected.
//  - `signal` is a runtime-only object; `toSerializableExecutionContext()`
//    strips it (and the raw BrandVoice payload) for logs, telemetry, and any
//    persisted job payloads.
// =============================================================================

import { randomUUID } from "crypto";
import { z } from "zod";
import type { AgentOptions } from "../types";
import type { BrandVoiceProfile } from "../../brand-voice";

export const SUPPORTED_AGENT_LOCALES = ["en", "vi"] as const;
export type AgentLocale = (typeof SUPPORTED_AGENT_LOCALES)[number];

const OBJECT_ID_LIKE = /^[a-fA-F0-9]{24}$/;
const SAFE_ID = /^[A-Za-z0-9_.:\-]{1,128}$/;

export class ExecutionContextValidationError extends Error {
  readonly status = 400;
  readonly code = "INVALID_EXECUTION_CONTEXT";

  constructor(message: string) {
    super(message);
    this.name = "ExecutionContextValidationError";
  }
}

/**
 * Serializable (non-runtime) portion of the canonical context.
 * `brandVoice` is validated for shape only here (plain object); content and
 * ownership validation remain the responsibility of BrandVoiceService.
 */
export const CanonicalExecutionContextSchema = z
  .object({
    requestId: z.string().regex(SAFE_ID, "requestId contains invalid characters"),
    userId: z.string().regex(OBJECT_ID_LIKE, "userId must be a verified 24-char ObjectId").optional(),
    articleId: z.string().regex(OBJECT_ID_LIKE, "articleId must be a 24-char ObjectId").optional(),
    locale: z.enum(SUPPORTED_AGENT_LOCALES),
    featureId: z.string().regex(SAFE_ID, "featureId contains invalid characters").optional(),
    workflowId: z.string().regex(SAFE_ID, "workflowId contains invalid characters").optional(),
    brandVoiceId: z.string().trim().min(1).max(128).optional(),
    brandVoice: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export interface CanonicalExecutionContext {
  readonly requestId: string;
  readonly userId?: string;
  readonly articleId?: string;
  readonly locale: AgentLocale;
  readonly featureId?: string;
  readonly workflowId?: string;
  readonly brandVoiceId?: string;
  readonly brandVoice?: Partial<BrandVoiceProfile>;
  /** Runtime-only cooperative cancellation signal (never serialized). */
  readonly signal?: AbortSignal;
}

export interface CreateExecutionContextParams {
  /**
   * Verified identity from authenticated backend context ONLY
   * (e.g. `req.userInfo._id`). Accepts ObjectId-like values with `toString()`.
   */
  readonly verifiedUserId?: unknown;
  readonly articleId?: unknown;
  readonly locale?: unknown;
  readonly featureId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly brandVoice?: unknown;
  readonly brandVoiceId?: unknown;
  readonly signal?: AbortSignal | undefined;
}

function toIdString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "object" && typeof (value as { toString?: unknown }).toString === "function") {
    const str = String(value);
    return str && str !== "[object Object]" ? str : undefined;
  }
  return undefined;
}

/**
 * Normalizes any locale-ish input into a supported agent locale.
 * Unsupported/missing values fall back to "en" (existing project default).
 */
export function normalizeAgentLocale(value: unknown): AgentLocale {
  if (typeof value !== "string") return "en";
  const lower = value.trim().toLowerCase();
  return (SUPPORTED_AGENT_LOCALES as readonly string[]).includes(lower) ? (lower as AgentLocale) : "en";
}

/**
 * Builds a frozen, validated per-invocation CanonicalExecutionContext.
 * Throws ExecutionContextValidationError (HTTP 400) on malformed identifiers.
 */
export function createExecutionContext(params: CreateExecutionContextParams = {}): CanonicalExecutionContext {
  const userId = toIdString(params.verifiedUserId);
  const articleId = toIdString(params.articleId);
  const requestId = params.requestId && params.requestId.trim() ? params.requestId.trim() : randomUUID();

  let brandVoiceId: string | undefined;
  if (params.brandVoiceId !== undefined && params.brandVoiceId !== null && params.brandVoiceId !== "") {
    if (typeof params.brandVoiceId !== "string") {
      throw new ExecutionContextValidationError("brandVoiceId must be a non-empty string.");
    }
    brandVoiceId = params.brandVoiceId.trim() || undefined;
  }

  let brandVoice: Record<string, unknown> | undefined;
  if (params.brandVoice !== undefined && params.brandVoice !== null) {
    if (typeof params.brandVoice !== "object" || Array.isArray(params.brandVoice)) {
      throw new ExecutionContextValidationError("brandVoice must be an object.");
    }
    // Empty object means "no selection" (matches BrandVoiceService semantics)
    if (Object.keys(params.brandVoice as Record<string, unknown>).length > 0) {
      brandVoice = params.brandVoice as Record<string, unknown>;
    }
  }

  const candidate = {
    requestId,
    locale: normalizeAgentLocale(params.locale),
    ...(userId !== undefined && { userId }),
    ...(articleId !== undefined && { articleId }),
    ...(params.featureId && { featureId: params.featureId }),
    ...(params.workflowId && { workflowId: params.workflowId }),
    ...(brandVoiceId !== undefined && { brandVoiceId }),
    ...(brandVoice !== undefined && { brandVoice }),
  };

  const parsed = CanonicalExecutionContextSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.join(".") || "context";
    throw new ExecutionContextValidationError(`Invalid execution context (${path}): ${issue?.message || "invalid"}`);
  }

  const ctx: CanonicalExecutionContext = {
    ...(parsed.data as Omit<CanonicalExecutionContext, "signal" | "brandVoice">),
    ...(brandVoice !== undefined && { brandVoice: brandVoice as Partial<BrandVoiceProfile> }),
    ...(params.signal !== undefined && { signal: params.signal }),
  };
  return Object.freeze(ctx);
}

/**
 * Maps a canonical context onto the existing AgentOptions envelope consumed by
 * BaseAgent -> ExecutionFacade. Agent-specific overrides (prompt version,
 * model, maxTokens) can be merged via `overrides` without mutating `ctx`.
 */
export function toAgentOptions(
  ctx: CanonicalExecutionContext,
  overrides: Omit<AgentOptions, "userId" | "brandVoice" | "brandVoiceId" | "signal"> = {}
): AgentOptions {
  const baseContext: Record<string, unknown> = {
    ...(overrides.context || {}),
    language: ctx.locale,
    requestId: ctx.requestId,
    ...(ctx.userId !== undefined && { userId: ctx.userId }),
    ...(ctx.articleId !== undefined && { articleId: ctx.articleId }),
    ...(ctx.featureId !== undefined && { featureId: ctx.featureId }),
    ...(ctx.workflowId !== undefined && { workflowId: ctx.workflowId }),
  };

  const result: Record<string, unknown> = {
    ...overrides,
    context: baseContext,
  };
  if (ctx.userId !== undefined) result.userId = ctx.userId;
  if (ctx.brandVoice !== undefined) result.brandVoice = ctx.brandVoice;
  if (ctx.brandVoiceId !== undefined) result.brandVoiceId = ctx.brandVoiceId;
  if (ctx.signal !== undefined) result.signal = ctx.signal;
  if (ctx.featureId !== undefined) result.featureId = ctx.featureId;
  return result as AgentOptions;
}

/**
 * Redacted, JSON-safe view for logs, telemetry, and persisted job payloads.
 * Never includes AbortSignal or raw BrandVoice profile contents.
 */
export function toSerializableExecutionContext(ctx: CanonicalExecutionContext): Record<string, unknown> {
  return {
    requestId: ctx.requestId,
    locale: ctx.locale,
    ...(ctx.userId !== undefined && { userId: ctx.userId }),
    ...(ctx.articleId !== undefined && { articleId: ctx.articleId }),
    ...(ctx.featureId !== undefined && { featureId: ctx.featureId }),
    ...(ctx.workflowId !== undefined && { workflowId: ctx.workflowId }),
    ...(ctx.brandVoiceId !== undefined && { brandVoiceId: ctx.brandVoiceId }),
    hasInlineBrandVoice: ctx.brandVoice !== undefined,
  };
}
