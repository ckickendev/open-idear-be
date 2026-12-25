// =============================================================================
//  AI TELEMETRY — COST CALCULATOR
//  ai/telemetry/costCalculator.ts
//
//  Design Decisions:
//  - Keeps cost calculations out of the logger and provider, making prices
//    easy to adjust without touching orchestration logic.
//  - Tracks pricing per million tokens in USD.
//  - Falls back to general defaults if model name is unrecognized.
// =============================================================================

import type { TokenUsage } from "../provider/types";
import { resolveModel } from "../config/models";

interface ModelPricing {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

/**
 * Standard paid rates in USD per 1,000,000 tokens, checked 2026-12-22.
 * Source: https://ai.google.dev/gemini-api/docs/pricing
 * Output includes thinking tokens. Retired models are priced as their replacement.
 */
const PRICING_REGISTRY: Readonly<Record<string, ModelPricing>> = {
  "gemini-4-carbon": { inputPerMillion: 4.00, outputPerMillion: 20.00 },
  "gemini-helium": { inputPerMillion: 1.50, outputPerMillion: 7.50 },
  // Rate from 2027-01-01. Half price until then.
  "gemini-3.8-flash": { inputPerMillion: 1.50, outputPerMillion: 7.50 },
  "gemini-3-flash-preview": { inputPerMillion: 0.50, outputPerMillion: 3.00 },
  "gemini-3.5-flash-lite": { inputPerMillion: 0.30, outputPerMillion: 2.50 },
  "claude-sonnet-4-5-20250929": { inputPerMillion: 3.00, outputPerMillion: 15.00 },
  // Unknown models: assume the default writing model rather than under-report
  "default": { inputPerMillion: 1.50, outputPerMillion: 7.50 },
};

/**
 * Calculate the estimated USD cost of an execution.
 */
export function calculateCost(modelName: string, usage?: TokenUsage): number {
  if (!usage) return 0;

  const normalizedModel = resolveModel(modelName.toLowerCase());
  const rates = PRICING_REGISTRY[normalizedModel] || PRICING_REGISTRY["default"]!;

  const inputCost = (usage.inputTokens / 1_000_000) * rates.inputPerMillion;
  const outputCost = (usage.outputTokens / 1_000_000) * rates.outputPerMillion;

  // Round to 6 decimal places to handle micro-cents cleanly
  return Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000;
}
