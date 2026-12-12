// =============================================================================
//  AEO REPORT CONTRACT (Sprint 4 WP6.4)
//  ai/research/aeo.schema.ts
//
//  Versioned, Zod-validated, size-bounded Answer Engine Optimization report.
//
//  The score is an explainable EDITORIAL HEURISTIC. It does not predict search
//  ranking or the probability of being cited by an AI answer engine.
//
//  Field names deliberately avoid the AIJob checkpoint forbidden-key list
//  (token, secret, provider, db, connection, ...).
// =============================================================================

import { z } from "zod";

export const AEO_REPORT_SCHEMA_VERSION = 1;
export const MAX_AEO_REPORT_BYTES = 32 * 1024; // 32 KB, inside the 256 KB AIJob checkpoint
export const MAX_AEO_ISSUES = 40;
export const MAX_AEO_REVISIONS = 25;
export const AEO_SCORE_DISCLAIMER =
  "Heuristic editorial score. It does not predict search ranking or the likelihood of AI answer-engine citation.";

export const AEODimensionEnum = z.enum([
  "direct_answer",
  "question_coverage",
  "structure",
  "entity_clarity",
  "citation_readiness",
  "faq_usefulness",
  "metadata_readiness",
]);
export type AEODimension = z.infer<typeof AEODimensionEnum>;

/** Documented weights (sum = 100). Unassessed dimensions are excluded and weights renormalized. */
export const AEO_DIMENSION_WEIGHTS: Readonly<Record<AEODimension, number>> = {
  direct_answer: 20,
  question_coverage: 15,
  structure: 15,
  entity_clarity: 15,
  citation_readiness: 15,
  faq_usefulness: 10,
  metadata_readiness: 10,
};

export const AEOIssueCategoryEnum = z.enum([
  "answer",
  "questions",
  "structure",
  "entity",
  "citation",
  "faq",
  "metadata",
]);
export const AEOSeverityEnum = z.enum(["low", "medium", "high", "critical"]);
/** `missing` = required information absent; `quality` = present but poorly executed. */
export const AEOIssueKindEnum = z.enum(["missing", "quality"]);

export const AEOIssueSchema = z.object({
  issueId: z.string().regex(/^aeo_issue_\d+$/),
  category: AEOIssueCategoryEnum,
  kind: AEOIssueKindEnum,
  severity: AEOSeverityEnum,
  explanation: z.string().min(1).max(400),
  location: z.string().max(200).optional(),
  excerpt: z.string().max(240).optional(),
  suggestedImprovement: z.string().min(1).max(400),
  /** Present when the issue originates from a FactCheckReport claim (read-only reference). */
  relatedClaimId: z.string().regex(/^clm_\d+$/).optional(),
});
export type AEOIssue = z.infer<typeof AEOIssueSchema>;

export const AEOScoreEntrySchema = z.object({
  dimension: AEODimensionEnum,
  weight: z.number().int().min(0).max(100),
  assessed: z.boolean(),
  /** 0–100 dimension score; null when not assessed. */
  score: z.number().min(0).max(100).nullable(),
  /** Weighted points earned (score * weight / 100); 0 when not assessed. */
  points: z.number().min(0).max(100),
  rule: z.string().max(300),
  deductions: z.array(z.string().max(200)).max(12),
  note: z.string().max(240).optional(),
});
export type AEOScoreEntry = z.infer<typeof AEOScoreEntrySchema>;

export const AEOSchemaRecommendationSchema = z.object({
  schemaType: z.enum(["Article", "TechArticle", "FAQPage", "BreadcrumbList"]),
  recommended: z.boolean(),
  reason: z.string().max(300),
  requirements: z.array(z.string().max(200)).max(6),
});
export type AEOSchemaRecommendation = z.infer<typeof AEOSchemaRecommendationSchema>;

export const AEORevisionSuggestionSchema = z.object({
  revisionId: z.string().regex(/^aeo_rev_\d+$/),
  issueId: z.string().regex(/^aeo_issue_\d+$/),
  priority: z.enum(["low", "medium", "high"]),
  affectedSection: z.string().max(200),
  suggestedChange: z.string().min(1).max(400),
  expectedImprovement: z.string().max(240),
  evidenceRequirement: z.string().max(240).optional(),
});
export type AEORevisionSuggestion = z.infer<typeof AEORevisionSuggestionSchema>;

export const AEOReportSchema = z.object({
  schemaVersion: z.literal(AEO_REPORT_SCHEMA_VERSION),
  aeoId: z.string().min(1).max(128),
  generatedAt: z.string().min(1).max(64),
  overallScore: z.number().int().min(0).max(100),
  scoreBreakdown: z.array(AEOScoreEntrySchema).length(7),
  strengths: z.array(z.string().max(200)).max(15),
  issues: z.array(AEOIssueSchema).max(MAX_AEO_ISSUES),
  questionCoverage: z.object({
    questionSource: z.enum(["outline_faq", "question_headings", "none"]),
    expectedCount: z.number().int().nonnegative(),
    coveredCount: z.number().int().nonnegative(),
    covered: z.array(z.string().max(200)).max(15),
    uncovered: z.array(z.string().max(200)).max(15),
    note: z.string().max(240),
  }),
  entityClarity: z.object({
    unexplainedAcronyms: z.array(z.string().max(20)).max(15),
    ambiguousReferenceCount: z.number().int().nonnegative(),
    inconsistentNames: z.array(z.string().max(120)).max(10),
    comparisonsMissingBasis: z.number().int().nonnegative(),
  }),
  answerReadiness: z.object({
    hasEarlyAnswer: z.boolean(),
    leadWordCount: z.number().int().nonnegative(),
    hasConciseLead: z.boolean(),
    headingCount: z.number().int().nonnegative(),
    descriptiveHeadingRatio: z.number().min(0).max(1),
  }),
  citationReadiness: z.object({
    evidenceContext: z.enum(["full", "research_only", "none"]),
    supportedClaims: z.number().int().nonnegative(),
    insufficientEvidenceClaims: z.number().int().nonnegative(),
    notVerifiableClaims: z.number().int().nonnegative(),
    conflictingClaims: z.number().int().nonnegative(),
    contradictedClaims: z.number().int().nonnegative(),
    visibleCitationMarkers: z.number().int().nonnegative(),
    note: z.string().max(300),
  }),
  schemaRecommendations: z.array(AEOSchemaRecommendationSchema).max(4),
  revisionSuggestions: z.array(AEORevisionSuggestionSchema).max(MAX_AEO_REVISIONS),
  limitations: z.array(z.string().max(300)).max(15),
  disclaimer: z.string().max(300),
});
export type AEOReport = z.infer<typeof AEOReportSchema>;

export function validateAEOReport(raw: unknown): AEOReport {
  const parsed = AEOReportSchema.parse(raw);
  const ids = new Set<string>();
  for (const issue of parsed.issues) {
    if (ids.has(issue.issueId)) throw new Error(`AEOReport integrity error: duplicate issueId "${issue.issueId}".`);
    ids.add(issue.issueId);
  }
  for (const rev of parsed.revisionSuggestions) {
    if (!ids.has(rev.issueId)) {
      throw new Error(`AEOReport integrity error: revision "${rev.revisionId}" references unknown issueId "${rev.issueId}".`);
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
  if (bytes > MAX_AEO_REPORT_BYTES) {
    throw new Error(`AEOReport exceeds maximum payload size (${bytes} > ${MAX_AEO_REPORT_BYTES} bytes).`);
  }
  return parsed;
}
