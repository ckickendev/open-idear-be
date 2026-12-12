// =============================================================================
//  FACT-CHECK CLAIM EXTRACTION & REPORT CONTRACT (Sprint 4 WP6.3)
//  ai/research/factCheck.schema.ts
//
//  Versioned, Zod-validated, strictly size-bounded contract for claim
//  extraction and evidence-grounded fact checking against a WP6.2 ResearchReport.
//
//  Invariants:
//  - `claimId` values are assigned deterministically in application code
//    (`clm_1`, `clm_2`, ...), NEVER invented by an LLM.
//  - Every referenced `sourceId` MUST exist in the provided `ResearchReport`.
//  - A claim CANNOT be classified `"supported"` or `"contradicted"` without at
//    least one retrieved source containing usable evidence text.
//  - Failed retrieval (`retrievalStatus === "failed"`) is NEVER evidence of
//    contradiction.
//  - Total serialized FactCheckReport size is bounded to
//    `MAX_FACT_CHECK_REPORT_BYTES` (64 KB) so it fits safely within the
//    existing 256 KB `AIJob` checkpoint cap alongside ResearchReport (128 KB).
// =============================================================================

import { z } from "zod";

export const FACT_CHECK_REPORT_SCHEMA_VERSION = 1;
export const MAX_FACT_CHECK_CLAIMS = 30;
export const MAX_CLAIM_TEXT_LEN = 600;
export const MAX_CLAIM_CONTEXT_LEN = 400;
export const MAX_EVIDENCE_EXPLANATION_LEN = 600;
export const MAX_REVISION_SUGGESTION_LEN = 500;
export const MAX_FACT_CHECK_REPORT_BYTES = 64 * 1024; // 64 KB (fits inside 256 KB AIJob checkpoint)

export const ClaimCategoryEnum = z.enum([
  "verifiable_statement",
  "quantitative",
  "date_timeline",
  "named_entity",
  "technical_spec",
  "comparative_causal",
]);
export type ClaimCategory = z.infer<typeof ClaimCategoryEnum>;

export const FactCheckClassificationEnum = z.enum([
  "supported",
  "contradicted",
  "insufficient_evidence",
  "conflicting",
  "not_verifiable",
]);
export type FactCheckClassification = z.infer<typeof FactCheckClassificationEnum>;

export const FactCheckStatusEnum = z.enum([
  "verified",
  "review_required",
  "issues_found",
  "insufficient_evidence",
]);
export type FactCheckStatus = z.infer<typeof FactCheckStatusEnum>;

export const ExtractedClaimSchema = z.object({
  claimId: z.string().regex(/^clm_\d+$/, "claimId must follow deterministic clm_<N> format"),
  claimText: z.string().min(1).max(MAX_CLAIM_TEXT_LEN),
  category: ClaimCategoryEnum,
  sectionHeading: z.string().max(200).optional(),
  contextExcerpt: z.string().max(MAX_CLAIM_CONTEXT_LEN).optional(),
});
export type ExtractedClaim = z.infer<typeof ExtractedClaimSchema>;

export const FactCheckClaimResultSchema = z.object({
  claimId: z.string().regex(/^clm_\d+$/, "claimId must follow deterministic clm_<N> format"),
  claimText: z.string().min(1).max(MAX_CLAIM_TEXT_LEN),
  category: ClaimCategoryEnum,
  classification: FactCheckClassificationEnum,
  sourceIds: z.array(z.string().regex(/^src_\d+$/)).max(8),
  evidenceExplanation: z.string().max(MAX_EVIDENCE_EXPLANATION_LEN),
  uncertaintyNote: z.string().max(400),
  sectionHeading: z.string().max(200).optional(),
  contextExcerpt: z.string().max(MAX_CLAIM_CONTEXT_LEN).optional(),
  revisionSuggestion: z.string().max(MAX_REVISION_SUGGESTION_LEN).optional(),
});
export type FactCheckClaimResult = z.infer<typeof FactCheckClaimResultSchema>;

export const FactCheckCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  supported: z.number().int().nonnegative(),
  contradicted: z.number().int().nonnegative(),
  insufficient_evidence: z.number().int().nonnegative(),
  conflicting: z.number().int().nonnegative(),
  not_verifiable: z.number().int().nonnegative(),
});
export type FactCheckCounts = z.infer<typeof FactCheckCountsSchema>;

export const FactCheckReportSchema = z.object({
  schemaVersion: z.literal(FACT_CHECK_REPORT_SCHEMA_VERSION),
  factCheckId: z.string().min(1).max(128),
  generatedAt: z.string().min(1).max(64),
  researchId: z.string().max(128).optional(),
  status: FactCheckStatusEnum,
  reviewRequired: z.boolean(),
  additionalResearchRequired: z.boolean(),
  counts: FactCheckCountsSchema,
  claims: z.array(FactCheckClaimResultSchema).max(MAX_FACT_CHECK_CLAIMS),
  warnings: z.array(z.string().max(300)).max(30),
  recommendations: z.array(z.string().max(300)).max(15),
});
export type FactCheckReport = z.infer<typeof FactCheckReportSchema>;
