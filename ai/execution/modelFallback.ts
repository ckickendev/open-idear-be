// =============================================================================
//  AI EXECUTION — MODEL FALLBACK FOR PERMANENT ERRORS
//  ai/execution/modelFallback.ts
//
//  A used-up quota or a rejected Claude key does not go away by retrying, but
//  another model can still do the work.
// =============================================================================

import { resolveModel, resolveProviderIdForModel } from "../config/models";
import { classifyAIError } from "./retryPolicy";

/**
 * The model that can take over after `err`, or undefined when none can.
 * A rejected Gemini key has no replacement: every other model needs it too.
 */
export function replacementModel(err: unknown, modelOrAlias?: string): string | undefined {
  if (!err) return undefined;
  const failed = modelOrAlias ? resolveModel(modelOrAlias) : undefined;
  const { category } = classifyAIError(err);
  let next: string | undefined;
  if (category === "quota_exceeded") next = resolveModel("fast");
  if (category === "auth_error" && resolveProviderIdForModel(failed) === "anthropic") next = resolveModel("quality");
  return next === failed ? undefined : next;
}
