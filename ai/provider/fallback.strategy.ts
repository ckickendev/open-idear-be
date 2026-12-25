// =============================================================================
//  AI PROVIDER — FALLBACK & MULTI-PROVIDER RESILIENCE STRATEGY
//  ai/provider/fallback.strategy.ts
//
//  Design Decisions:
//  - Resolves primary and secondary providers from the central registry.
//  - Implements a retry-on-fallback execution strategy, wrapping LLM calls in a
//    failover chain.
// =============================================================================

import { providerRegistry } from "./registry";
import type { AIProvider } from "./types";
import { AIError } from "./types";
import { classifyAIError } from "../execution/retryPolicy";

export class FallbackStrategy {
  /**
   * Resolves the primary provider, falling back to a secondary registered provider
   * ONLY if the primary failure is eligible for failover (never on cancelled,
   * 400, 401, 403, quota_exceeded, or parse_error).
   */
  async executeWithFallback<T>(
    executeFn: (provider: AIProvider) => Promise<T>,
    preferredProviderId?: string
  ): Promise<T> {
    const rawProviderIds = providerRegistry.list();
    if (rawProviderIds.length === 0) {
      throw new AIError(
        "No providers registered in FallbackStrategy.",
        "model_error",
        false
      );
    }

    // Place the requested provider (e.g. "anthropic" for claude-* models) first
    const providerIds =
      preferredProviderId && rawProviderIds.includes(preferredProviderId)
        ? [preferredProviderId, ...rawProviderIds.filter((id) => id !== preferredProviderId)]
        : rawProviderIds;

    let firstError: Error | undefined;
    let lastError: Error | undefined;

    for (let i = 0; i < providerIds.length; i++) {
      const providerId = providerIds[i];
      try {
        const provider = providerRegistry.get(providerId);
        return await executeFn(provider);
      } catch (err: any) {
        lastError = err;
        firstError ??= err;
        const classified = classifyAIError(err);
        // A backup provider with a missing or rejected key must not hide why the
        // provider the author chose failed: that failure is usually temporary.
        if (i > 0 && classified.category === "auth_error") {
          throw firstError;
        }
        const hasNext = i < providerIds.length - 1;
        if (!classified.failoverEligible || !hasNext) {
          throw err;
        }
        console.warn(
          `[FallbackStrategy] Provider "${providerId}" failed (${classified.reason}). Failing over to "${providerIds[i + 1]}".`
        );
      }
    }

    throw lastError || new Error("All providers in fallback chain failed.");
  }
}

export const fallbackStrategy = new FallbackStrategy();
