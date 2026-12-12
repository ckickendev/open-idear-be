// =============================================================================
//  RESEARCH EVIDENCE & RESEARCH REPORT CONTRACT (Sprint 4 WP6.1 + WP6.2)
//  ai/research/evidence.schema.ts
//
//  Versioned, Zod-validated, strictly size-bounded contract for retrieved
//  external sources and synthesized research findings.
//
//  Invariants:
//  - `sourceId` values are assigned deterministically in application code
//    (`src_1`, `src_2`, ...), NEVER invented by an LLM.
//  - `findingId` values are assigned deterministically in application code
//    (`fnd_1`, `fnd_2`, ...) and MUST be unique.
//  - A finding CANNOT be classified `"supported"` unless it references at least
//    one successfully retrieved source (`retrievalStatus === "retrieved"`) that
//    contains usable extracted text or snippet content (URL/title alone is
//    never sufficient proof).
//  - Failed retrieval (`retrievalStatus === "failed"`) is never treated as
//    evidence against a claim.
//  - Total serialized ResearchReport size is bounded to `MAX_RESEARCH_REPORT_BYTES`
//    (128 KB) so it fits safely within the existing 256 KB `AIJob` checkpoint cap.
// =============================================================================

import { z } from "zod";

export const RESEARCH_REPORT_SCHEMA_VERSION = 1;
export const MAX_RESEARCH_SOURCES = 8;
export const MAX_RESEARCH_FINDINGS = 20;
export const MAX_SOURCE_TITLE_LEN = 200;
export const MAX_SOURCE_SNIPPET_LEN = 600;
export const MAX_SOURCE_EXCERPT_LEN = 4_000;
export const MAX_EVIDENCE_SNIPPET_LEN = 500;
export const MAX_UNCERTAINTY_NOTE_LEN = 400;
export const MAX_CONFLICT_EXPLANATION_LEN = 500;
export const MIN_USABLE_EVIDENCE_CHARS = 10;
export const MAX_RESEARCH_REPORT_BYTES = 128 * 1024; // 128 KB (fits comfortably in 256 KB AIJob checkpoint)

export const ResearchRetrievalStatusEnum = z.enum([
  "retrieved",
  "snippet_only",
  "failed",
]);
export type ResearchRetrievalStatus = z.infer<typeof ResearchRetrievalStatusEnum>;

export const FindingClassificationEnum = z.enum([
  "supported",
  "inferred",
  "unverified",
  "conflicting",
]);
export type FindingClassification = z.infer<typeof FindingClassificationEnum>;

export const ResearchReportStatusEnum = z.enum([
  "completed",
  "partial",
  "insufficient_evidence",
  "unavailable",
]);
export type ResearchReportStatus = z.infer<typeof ResearchReportStatusEnum>;

export const ResearchSourceSchema = z.object({
  sourceId: z.string().regex(/^src_\d+$/, "sourceId must follow deterministic src_<N> format"),
  url: z.string().url().max(2048),
  canonicalUrl: z.string().url().max(2048),
  title: z.string().min(1).max(MAX_SOURCE_TITLE_LEN),
  publisher: z.string().min(1).max(120),
  domain: z.string().min(1).max(255),
  publishedAt: z.string().max(64).optional(),
  retrievedAt: z.string().min(1).max(64),
  snippet: z.string().max(MAX_SOURCE_SNIPPET_LEN),
  extractedContent: z.string().max(MAX_SOURCE_EXCERPT_LEN).optional(),
  retrievalStatus: ResearchRetrievalStatusEnum,
});
export type ResearchSource = z.infer<typeof ResearchSourceSchema>;

export const ResearchFindingSchema = z.object({
  findingId: z.string().regex(/^fnd_\d+$/, "findingId must follow deterministic fnd_<N> format"),
  statement: z.string().min(1).max(1000),
  sourceIds: z.array(z.string().regex(/^src_\d+$/)).max(MAX_RESEARCH_SOURCES),
  evidenceSummary: z.string().max(1000),
  classification: FindingClassificationEnum,
  evidenceSnippet: z.string().max(MAX_EVIDENCE_SNIPPET_LEN).optional(),
  uncertaintyNote: z.string().max(MAX_UNCERTAINTY_NOTE_LEN).optional(),
  conflictExplanation: z.string().max(MAX_CONFLICT_EXPLANATION_LEN).optional(),
});
export type ResearchFinding = z.infer<typeof ResearchFindingSchema>;

export const ResearchValidationStatsSchema = z.object({
  totalSources: z.number().int().nonnegative(),
  retrievedSources: z.number().int().nonnegative(),
  usableSources: z.number().int().nonnegative(),
  failedSources: z.number().int().nonnegative(),
  totalFindings: z.number().int().nonnegative(),
  supportedCount: z.number().int().nonnegative(),
  inferredCount: z.number().int().nonnegative(),
  unverifiedCount: z.number().int().nonnegative(),
  conflictingCount: z.number().int().nonnegative(),
  droppedFabricatedRefs: z.number().int().nonnegative(),
  downgradedUnsupported: z.number().int().nonnegative(),
});
export type ResearchValidationStats = z.infer<typeof ResearchValidationStatsSchema>;

export const ResearchValidationSummarySchema = z.object({
  valid: z.boolean(),
  warningCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warnings: z.array(z.string().max(300)).max(30),
  errors: z.array(z.string().max(300)).max(30),
  stats: ResearchValidationStatsSchema,
});
export type ResearchValidationSummary = z.infer<typeof ResearchValidationSummarySchema>;

export const ResearchReportSchema = z.object({
  schemaVersion: z.literal(RESEARCH_REPORT_SCHEMA_VERSION),
  researchId: z.string().min(1).max(128),
  query: z.string().min(1).max(400),
  topic: z.string().min(1).max(500),
  locale: z.enum(["en", "vi"]),
  generatedAt: z.string().min(1).max(64),
  retrievedAt: z.string().min(1).max(64),
  sources: z.array(ResearchSourceSchema).max(MAX_RESEARCH_SOURCES),
  findings: z.array(ResearchFindingSchema).max(MAX_RESEARCH_FINDINGS),
  limitations: z.array(z.string().max(400)).max(20),
  status: ResearchReportStatusEnum,
  validationSummary: ResearchValidationSummarySchema.optional(),
});
export type ResearchReport = z.infer<typeof ResearchReportSchema>;

/**
 * Determines whether a source has actually been retrieved AND contains usable
 * evidence text (extracted page body or meaningful snippet).
 * A URL and title alone NEVER qualify as usable evidence.
 */
export function hasUsableEvidenceContent(source: ResearchSource): boolean {
  if (!source || source.retrievalStatus !== "retrieved") return false;
  const extracted = typeof source.extractedContent === "string" ? source.extractedContent.trim() : "";
  const snippet = typeof source.snippet === "string" ? source.snippet.trim() : "";
  const bestText = extracted.length >= snippet.length ? extracted : snippet;
  return bestText.length >= MIN_USABLE_EVIDENCE_CHARS;
}

/**
 * Deterministic provenance sanitizer & validator applied to raw LLM findings:
 * 1. Strips any fabricated `sourceId` not present in the actual retrieved sources.
 * 2. Downgrades any `"supported"` or `"inferred"` finding lacking at least one
 *    `"retrieved"` source with usable evidence text to `"unverified"`.
 * 3. Preserves `"conflicting"` findings explicitly without collapsing them.
 * 4. Assigns deterministic unique `findingId`s (`fnd_1..fnd_N`).
 */
export function sanitizeAndValidateFindings(
  rawFindings: Array<{
    findingId?: unknown;
    statement?: unknown;
    sourceIds?: unknown;
    evidenceSummary?: unknown;
    classification?: unknown;
    evidenceSnippet?: unknown;
    uncertaintyNote?: unknown;
    conflictExplanation?: unknown;
  }>,
  sources: ResearchSource[]
): {
  findings: ResearchFinding[];
  droppedFabricatedRefs: number;
  downgradedUnsupported: number;
  warnings: string[];
} {
  const sourceById = new Map<string, ResearchSource>();
  for (const s of sources) {
    sourceById.set(s.sourceId, s);
  }
  const usableRetrievedIds = new Set(
    sources.filter((s) => hasUsableEvidenceContent(s)).map((s) => s.sourceId)
  );

  const findings: ResearchFinding[] = [];
  const warnings: string[] = [];
  let droppedFabricatedRefs = 0;
  let downgradedUnsupported = 0;

  for (const raw of rawFindings || []) {
    if (findings.length >= MAX_RESEARCH_FINDINGS) break;
    if (!raw || typeof raw.statement !== "string" || !raw.statement.trim()) continue;

    const findingId = `fnd_${findings.length + 1}`;
    const rawIds = Array.isArray(raw.sourceIds) ? raw.sourceIds : [];
    const verifiedIds: string[] = [];
    for (const id of rawIds) {
      if (typeof id === "string" && sourceById.has(id)) {
        if (!verifiedIds.includes(id)) verifiedIds.push(id);
      } else {
        droppedFabricatedRefs++;
        warnings.push(`Finding ${findingId}: dropped fabricated or unknown sourceId "${String(id).slice(0, 64)}".`);
      }
    }

    const rawCls = typeof raw.classification === "string" ? raw.classification : "unverified";
    let classification: FindingClassification =
      rawCls === "supported" ||
      rawCls === "inferred" ||
      rawCls === "unverified" ||
      rawCls === "conflicting"
        ? rawCls
        : "unverified";

    const usableReferencedIds = verifiedIds.filter((id) => usableRetrievedIds.has(id));
    const failedReferencedIds = verifiedIds.filter((id) => sourceById.get(id)?.retrievalStatus === "failed");

    let uncertaintyNote =
      typeof raw.uncertaintyNote === "string" && raw.uncertaintyNote.trim()
        ? raw.uncertaintyNote.trim().slice(0, MAX_UNCERTAINTY_NOTE_LEN)
        : undefined;

    let conflictExplanation =
      typeof raw.conflictExplanation === "string" && raw.conflictExplanation.trim()
        ? raw.conflictExplanation.trim().slice(0, MAX_CONFLICT_EXPLANATION_LEN)
        : undefined;

    if (classification === "supported" && usableReferencedIds.length === 0) {
      classification = "unverified";
      downgradedUnsupported++;
      const reason =
        failedReferencedIds.length > 0
          ? "Referenced source(s) failed retrieval; failed retrieval is not evidence for or against the claim."
          : "No retrieved source with usable evidence text supports this claim.";
      uncertaintyNote = uncertaintyNote || reason;
      warnings.push(`Finding ${findingId}: downgraded "supported" -> "unverified" (${reason})`);
    } else if (classification === "inferred" && usableReferencedIds.length === 0) {
      classification = "unverified";
      downgradedUnsupported++;
      const reason = "Inference lacked any retrieved source with usable evidence text.";
      uncertaintyNote = uncertaintyNote || reason;
      warnings.push(`Finding ${findingId}: downgraded "inferred" -> "unverified" (${reason})`);
    } else if (classification === "conflicting") {
      if (!conflictExplanation) {
        conflictExplanation = "Retrieved sources present differing or conflicting positions on this point.";
      }
      if (usableReferencedIds.length < 2) {
        warnings.push(
          `Finding ${findingId}: marked "conflicting" with fewer than 2 usable retrieved sources (${usableReferencedIds.length}).`
        );
      }
    }

    let evidenceSnippet =
      typeof raw.evidenceSnippet === "string" && raw.evidenceSnippet.trim()
        ? raw.evidenceSnippet.trim().slice(0, MAX_EVIDENCE_SNIPPET_LEN)
        : undefined;

    if (!evidenceSnippet && usableReferencedIds.length > 0) {
      const primarySource = sourceById.get(usableReferencedIds[0]);
      const rawText = primarySource?.extractedContent?.trim() || primarySource?.snippet?.trim() || "";
      if (rawText.length >= MIN_USABLE_EVIDENCE_CHARS) {
        evidenceSnippet = rawText.slice(0, MAX_EVIDENCE_SNIPPET_LEN);
      }
    }

    const evidenceSummary =
      typeof raw.evidenceSummary === "string" ? raw.evidenceSummary.trim().slice(0, 1000) : "";

    findings.push({
      findingId,
      statement: raw.statement.trim().slice(0, 1000),
      sourceIds: verifiedIds,
      evidenceSummary,
      classification,
      ...(evidenceSnippet !== undefined && { evidenceSnippet }),
      ...(uncertaintyNote !== undefined && { uncertaintyNote }),
      ...(conflictExplanation !== undefined && { conflictExplanation }),
    });
  }

  return { findings, droppedFabricatedRefs, downgradedUnsupported, warnings };
}

/**
 * Validates a ResearchReport against Zod schema, unique source/finding IDs,
 * provenance invariants (including usable retrieved evidence), and total
 * serialized byte ceiling (`MAX_RESEARCH_REPORT_BYTES`).
 */
export function validateResearchReport(raw: unknown): ResearchReport {
  const parsed = ResearchReportSchema.parse(raw);

  const seenSourceIds = new Set<string>();
  const usableRetrievedIds = new Set<string>();

  for (const source of parsed.sources) {
    if (seenSourceIds.has(source.sourceId)) {
      throw new Error(`ResearchReport integrity error: duplicate sourceId "${source.sourceId}".`);
    }
    seenSourceIds.add(source.sourceId);

    const protocol = new URL(source.url).protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error(`ResearchReport integrity error: source "${source.sourceId}" uses unsupported protocol "${protocol}".`);
    }

    if (hasUsableEvidenceContent(source)) {
      usableRetrievedIds.add(source.sourceId);
    }
  }

  const seenFindingIds = new Set<string>();
  for (const finding of parsed.findings) {
    if (seenFindingIds.has(finding.findingId)) {
      throw new Error(`ResearchReport integrity error: duplicate findingId "${finding.findingId}".`);
    }
    seenFindingIds.add(finding.findingId);

    for (const sid of finding.sourceIds) {
      if (!seenSourceIds.has(sid)) {
        throw new Error(`ResearchReport integrity error: finding "${finding.findingId}" references unknown sourceId "${sid}".`);
      }
    }
    if (finding.classification === "supported" && !finding.sourceIds.some((id) => usableRetrievedIds.has(id))) {
      throw new Error(
        `ResearchReport integrity error: finding "${finding.findingId}" is marked "supported" without a retrieved source containing usable evidence.`
      );
    }
  }

  const bytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
  if (bytes > MAX_RESEARCH_REPORT_BYTES) {
    throw new Error(
      `ResearchReport exceeds maximum payload size (${bytes} > ${MAX_RESEARCH_REPORT_BYTES} bytes).`
    );
  }

  return parsed;
}
