// =============================================================================
//  CANONICAL AGENT CONTRACTS & COMPATIBILITY ADAPTERS (Sprint 3 WP5.1A)
//  ai/agent/canonical/contracts.ts
//
//  Defines validated input/output contracts, execution metadata, error &
//  cancellation semantics, and lossless compatibility adapters for:
//    - PlannerAgent
//    - OutlineAgent
//    - WriterAgent
//    - PublisherAgent (strictly non-publishing; human approval mandatory)
//
//  Note: WP5.1A establishes the contracts and narrow adapters ONLY.
//  Unifying the underlying agent/orchestrator implementations is WP5.1B.
// =============================================================================

import { z } from "zod";
import { PlannerSchema, type PlannerOutline } from "../planner.schema";
import {
  VisualSuggestionSchema,
  ImageSuggestionSchema,
  WriterSchema,
  type WriterOutput,
} from "../writer.schema";
import {
  PublisherPlannerSchema,
  type PublisherPlan,
} from "../publisher/publisherPlanner.schema";
import {
  ContentIdeaSchema,
  ContentBriefSchema,
  ContentOutlineSchema,
  ContentGoalEnum,
  type ContentBrief,
  type ContentOutline,
} from "../../content-studio/schemas";
import type { CanonicalExecutionContext } from "./executionContext";
import type { TokenUsage } from "../../provider/types";

// =============================================================================
//  1. COMMON EXECUTION ENVELOPE, ERROR & METADATA CONTRACTS
// =============================================================================

export const CanonicalAgentErrorCodeEnum = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "RATE_LIMITED",
  "CONCURRENCY_LIMIT_EXCEEDED",
  "PROVIDER_ERROR",
  "CANCELLED",
]);
export type CanonicalAgentErrorCode = z.infer<typeof CanonicalAgentErrorCodeEnum>;

export const CanonicalAgentErrorSchema = z.object({
  code: CanonicalAgentErrorCodeEnum,
  status: z.number().int().min(400).max(599),
  message: z.string().min(1),
  retryable: z.boolean(),
});
export type CanonicalAgentError = z.infer<typeof CanonicalAgentErrorSchema>;

export const CanonicalExecutionMetadataSchema = z.object({
  requestId: z.string().min(1),
  promptName: z.string().min(1),
  promptVersion: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  executionTimeMs: z.number().nonnegative(),
  estimatedCost: z.number().nonnegative().optional(),
  featureId: z.string().optional(),
  workflowId: z.string().optional(),
});
export type CanonicalExecutionMetadata = z.infer<typeof CanonicalExecutionMetadataSchema> & {
  readonly tokenUsage?: TokenUsage;
};

export interface CanonicalAgentRequest<TPayload> {
  readonly payload: TPayload;
  readonly context: CanonicalExecutionContext;
}

export interface CanonicalAgentResponse<TOutput> {
  readonly success: boolean;
  readonly data?: TOutput;
  readonly error?: CanonicalAgentError;
  readonly meta: CanonicalExecutionMetadata;
}

// =============================================================================
//  2. PLANNER AGENT CONTRACT
// =============================================================================

export const CanonicalPlannerInputSchema = z.object({
  topic: z.string().trim().min(1, "topic is required").max(500),
  audience: z.string().trim().min(1, "audience is required").max(300),
  goal: z.string().trim().min(1, "goal is required").max(300),
  tone: z.string().trim().min(1, "tone is required").max(100),
  length: z.string().trim().min(1, "length is required").max(100),
  category: z.string().trim().min(1, "category is required").max(120),
  contentGoal: ContentGoalEnum.optional(),
  selectedIdea: ContentIdeaSchema.optional(),
});
export type CanonicalPlannerInput = z.infer<typeof CanonicalPlannerInputSchema>;

export const CanonicalPlannerOutputSchema = PlannerSchema;
export type CanonicalPlannerOutput = z.infer<typeof CanonicalPlannerOutputSchema>;

// =============================================================================
//  3. OUTLINE AGENT CONTRACT
// =============================================================================

export const CanonicalOutlineInputSchema = z.object({
  idea: ContentIdeaSchema,
  contentBrief: ContentBriefSchema, // Preserves canonical targetAudience: string[]
  plannerOutput: CanonicalPlannerOutputSchema.optional(),
  language: z.enum(["en", "vi"]).optional(),
});
export type CanonicalOutlineInput = z.infer<typeof CanonicalOutlineInputSchema>;

export const CanonicalOutlineOutputSchema = ContentOutlineSchema;
export type CanonicalOutlineOutput = z.infer<typeof CanonicalOutlineOutputSchema>;

// =============================================================================
//  4. WRITER AGENT CONTRACT
// =============================================================================

export const CanonicalWriterInputSchema = z
  .object({
    /** Canonical ContentOutline (preferred) */
    outline: ContentOutlineSchema.optional(),
    /** @deprecated Legacy PlannerOutline; retained for backward-compatible callers until WP5.1B */
    plan: PlannerSchema.optional(),
    brief: ContentBriefSchema.optional(),
    additionalInstructions: z.string().max(4000).optional(),
    includeBlocks: z.boolean().optional(),
  })
  .refine((data) => Boolean(data.outline || data.plan), {
    message: "Either outline (ContentOutline) or plan (PlannerOutline) is required",
    path: ["outline"],
  });
export type CanonicalWriterInput = z.infer<typeof CanonicalWriterInputSchema>;

export const CanonicalWriterOutputSchema = z.object({
  /** Authoritative rich HTML when produced/available (never overwritten by lossy Markdown) */
  html: z.string().optional(),
  /** Markdown output from WriterAgent */
  markdown: z.string().min(1, "markdown is required"),
  wordCount: z.number().int().positive(),
  estimatedReadingTime: z.number().int().positive(),
  blocks: z.array(z.record(z.string(), z.unknown())).optional(),
  contentVersion: z.enum(["blocks-v1", "html-v1"]).optional(),
  visualSuggestions: z.array(VisualSuggestionSchema).default([]),
  imageSuggestions: z.array(ImageSuggestionSchema).optional(),
});
export type CanonicalWriterOutput = z.infer<typeof CanonicalWriterOutputSchema>;

// =============================================================================
//  5. PUBLISHER AGENT CONTRACT (STRICTLY NON-PUBLISHING)
// =============================================================================

export const CanonicalPublishCheckResultSchema = z.object({
  taskId: z.string().min(1),
  success: z.boolean(),
  severity: z.enum(["info", "warning", "error"]),
  message: z.string().optional(),
  outputData: z.record(z.string(), z.unknown()).optional(),
});
export type CanonicalPublishCheckResult = z.infer<typeof CanonicalPublishCheckResultSchema>;

export const CanonicalPublisherInputSchema = z
  .object({
    postId: z.string().regex(/^[a-fA-F0-9]{24}$/, "postId must be a valid ObjectId"),
    title: z.string().trim().min(1, "title is required").max(500),
    /** Authoritative rich HTML when present (never converted to lossy Markdown) */
    html: z.string().optional(),
    /** Auxiliary Markdown when HTML is not yet populated */
    markdown: z.string().optional(),
    tasks: z
      .array(z.enum(["metadata", "seo", "review", "category", "coverImage", "smartPublish"]))
      .optional(),
  })
  .refine((data) => Boolean((data.html && data.html.trim()) || (data.markdown && data.markdown.trim())), {
    message: "Either html or markdown content is required for publishing validation",
    path: ["html"],
  });
export type CanonicalPublisherInput = z.infer<typeof CanonicalPublisherInputSchema>;

export const CanonicalPublisherOutputSchema = z.object({
  isReady: z.boolean(),
  /** Hard contract invariant: PublisherAgent NEVER publishes automatically */
  requiresHumanApproval: z.literal(true),
  published: z.literal(false),
  checks: z.record(z.string(), CanonicalPublishCheckResultSchema),
  warnings: z.array(z.string()).default([]),
  missingFields: z.array(z.string()).default([]),
});
export type CanonicalPublisherOutput = z.infer<typeof CanonicalPublisherOutputSchema>;

// =============================================================================
//  6. LOSS-MINIMIZING COMPATIBILITY ADAPTERS (DEPRECATED REMOVAL TARGET: WP5.1B)
// =============================================================================

/**
 * @deprecated Compatibility adapter bridging canonical `ContentOutline` to
 * legacy `PlannerOutline` for existing `/ai/v1/writer` callers. Preserves
 * section purposes and key points without discarding FAQ or introduction
 * (which are returned in `preservedExtras` so callers can pass them in
 * `additionalInstructions`). Scheduled for retirement in WP5.1B.
 */
export function adaptContentOutlineToLegacyPlannerOutline(
  outline: ContentOutline,
  meta: {
    keywords?: string[];
    difficulty?: "beginner" | "intermediate" | "advanced";
    estimatedReadingTime?: number;
  } = {}
): {
  plan: PlannerOutline;
  preservedExtras: {
    introduction: string;
    conclusion: string;
    faq: ContentOutline["faq"];
  };
} {
  const validated = ContentOutlineSchema.parse(outline);
  const plan: PlannerOutline = PlannerSchema.parse({
    title: validated.title,
    difficulty: meta.difficulty ?? "intermediate",
    estimatedReadingTime: meta.estimatedReadingTime ?? Math.max(5, validated.sections.length * 2),
    keywords: meta.keywords && meta.keywords.length > 0 ? meta.keywords : [validated.title],
    outline: validated.sections.map((section) => ({
      title: section.heading,
      description: [section.purpose, ...section.keyPoints].filter(Boolean).join(" — "),
      level: 2,
    })),
  });

  return {
    plan,
    preservedExtras: {
      introduction: validated.introduction,
      conclusion: validated.conclusion,
      faq: validated.faq,
    },
  };
}

/**
 * @deprecated Compatibility adapter bridging canonical `ContentOutline` to
 * `PublisherPlan` for `PublisherOrchestrator` until WP5.1B unification.
 */
export function adaptContentOutlineToPublisherPlan(
  outline: ContentOutline,
  meta: {
    keywords?: string[];
    searchIntent?: "informational" | "navigational" | "transactional";
    difficulty?: "beginner" | "intermediate" | "advanced";
    estimatedReadingTime?: number;
  } = {}
): PublisherPlan {
  const validated = ContentOutlineSchema.parse(outline);
  return PublisherPlannerSchema.parse({
    title: validated.title,
    keywords: meta.keywords && meta.keywords.length > 0 ? meta.keywords : [validated.title],
    searchIntent: meta.searchIntent ?? "informational",
    difficulty: meta.difficulty ?? "intermediate",
    estimatedReadingTime: meta.estimatedReadingTime ?? Math.max(5, validated.sections.length * 2),
    outline: validated.sections.map((section) => ({
      title: section.heading,
      description: [section.purpose, ...section.keyPoints].filter(Boolean).join(" — "),
      level: 2 as const,
    })),
  });
}

/**
 * Normalizes legacy `WriterOutput` into `CanonicalWriterOutput` while
 * preserving authoritative `html` if supplied (never overwriting HTML with
 * lossy Markdown).
 */
export function adaptWriterOutputToCanonical(
  output: WriterOutput,
  extras: {
    html?: string;
    blocks?: Array<Record<string, unknown>>;
    contentVersion?: "blocks-v1" | "html-v1";
  } = {}
): CanonicalWriterOutput {
  const validated = WriterSchema.parse(output);
  return CanonicalWriterOutputSchema.parse({
    ...(extras.html !== undefined && { html: extras.html }),
    markdown: validated.markdown,
    wordCount: validated.wordCount,
    estimatedReadingTime: validated.estimatedReadingTime,
    ...(extras.blocks !== undefined && { blocks: extras.blocks }),
    ...(extras.contentVersion !== undefined && { contentVersion: extras.contentVersion }),
    visualSuggestions: validated.visualSuggestions,
    imageSuggestions: validated.imageSuggestions,
  });
}

/**
 * Wraps `PublishingEngine.executeAll()` / `executeTask()` outputs into the
 * canonical non-publishing `CanonicalPublisherOutput` contract.
 */
export function buildCanonicalPublisherOutput(params: {
  isReady: boolean;
  checks: Record<string, CanonicalPublishCheckResult>;
  warnings?: string[];
  missingFields?: string[];
}): CanonicalPublisherOutput {
  return CanonicalPublisherOutputSchema.parse({
    isReady: params.isReady,
    requiresHumanApproval: true,
    published: false,
    checks: params.checks,
    warnings: params.warnings ?? [],
    missingFields: params.missingFields ?? [],
  });
}

export type { ContentBrief, ContentOutline, PlannerOutline, PublisherPlan, WriterOutput };
