// =============================================================================
//  DETERMINISTIC FACT-CHECK VALIDATION SERVICE (Sprint 4 WP6.3)
//  ai/research/factCheckValidator.service.ts
//
//  Pure, zero-LLM deterministic validation & normalization for FactCheckAgent
//  claim extraction and evidence matching against a WP6.2 ResearchReport.
//
//  Invariants:
//  - Never performs an LLM call or web request.
//  - Excludes non-factual opinions, recommendations, clearly labeled hypotheses,
//    and editorial transitions from factual claim verification.
//  - Assigns deterministic stable `claimId`s (`clm_1..clm_N`) in application code.
//  - Rejects/strips fabricated `sourceIds` not present in ResearchReport.
//  - Enforces usable retrieved evidence (`hasUsableEvidenceContent(source)`):
//    URL/title alone and failed retrieval NEVER count as supporting or
//    contradicting evidence.
//  - Preserves conflicting evidence explicitly without collapsing to one side.
//  - Computes `counts`, `additionalResearchRequired`, `reviewRequired`, and
//    `status` deterministically — never trusting LLM confidence alone.
// =============================================================================

import {
  hasUsableEvidenceContent,
  type ResearchReport,
  type ResearchSource,
} from "./evidence.schema";
import {
  FACT_CHECK_REPORT_SCHEMA_VERSION,
  MAX_FACT_CHECK_CLAIMS,
  MAX_CLAIM_TEXT_LEN,
  MAX_CLAIM_CONTEXT_LEN,
  MAX_EVIDENCE_EXPLANATION_LEN,
  MAX_REVISION_SUGGESTION_LEN,
  MAX_FACT_CHECK_REPORT_BYTES,
  FactCheckReportSchema,
  type ClaimCategory,
  type FactCheckClassification,
  type FactCheckClaimResult,
  type FactCheckCounts,
  type FactCheckReport,
  type FactCheckStatus,
} from "./factCheck.schema";

export interface RawFactCheckClaimCandidate {
  claimId?: unknown;
  claimText?: unknown;
  category?: unknown;
  classification?: unknown;
  sourceIds?: unknown;
  evidenceExplanation?: unknown;
  uncertaintyNote?: unknown;
  sectionHeading?: unknown;
  contextExcerpt?: unknown;
  revisionSuggestion?: unknown;
  isFactual?: unknown;
}

const VALID_CATEGORIES = new Set<ClaimCategory>([
  "verifiable_statement",
  "quantitative",
  "date_timeline",
  "named_entity",
  "technical_spec",
  "comparative_causal",
]);

const VALID_CLASSIFICATIONS = new Set<FactCheckClassification>([
  "supported",
  "contradicted",
  "insufficient_evidence",
  "conflicting",
  "not_verifiable",
]);

/**
 * Patterns identifying clearly non-factual text that should NOT be treated
 * as factual claims requiring verification (opinions, recommendations,
 * clearly labeled hypotheses, creative transitions).
 */
const NON_FACTUAL_PATTERNS: RegExp[] = [
  /^\s*(in my opinion|i think|i believe|personally|arguably|subjectively)\b/i,
  /^\s*(we recommend|i recommend|you should consider|consider using|try adopting|it is worth)\b/i,
  /^\s*(hypothetically|as a hypothesis|suppose that|assuming for the sake of argument|what if)\b/i,
  /^\s*(let['’]s dive into|in the next section|next, we will explore|as we saw earlier|to wrap up|in conclusion)\b/i,
];

/**
 * Returns true if the candidate text is clearly non-factual (opinion,
 * recommendation, clearly labeled hypothesis, or editorial transition).
 */
export function isNonFactualStatement(text: string): boolean {
  if (!text || typeof text !== "string") return true;
  const trimmed = text.trim();
  if (trimmed.length < 8) return true;
  return NON_FACTUAL_PATTERNS.some((re) => re.test(trimmed));
}

function inferDefaultCategory(text: string): ClaimCategory {
  if (/\b(19\d{2}|20\d{2}|january|february|march|april|may|june|july|august|september|october|november|december|q[1-4]\s+20\d{2})\b/i.test(text)) {
    return "date_timeline";
  }
  if (/\b\d+(\.\d+)?\s*(%|ms|s|kb|mb|gb|tb|x|times|million|billion|thousand|requests|users)\b/i.test(text)) {
    return "quantitative";
  }
  if (/\b(faster than|slower than|higher than|lower than|causes|leads to|results in|reduces|increases)\b/i.test(text)) {
    return "comparative_causal";
  }
  if (/\b(api|http|https|tls|ipv[46]|mongodb|redis|node\.js|rfc\s*\d+|version\s+\d+)\b/i.test(text)) {
    return "technical_spec";
  }
  return "verifiable_statement";
}

function defaultRevisionSuggestion(classification: FactCheckClassification): string | undefined {
  switch (classification) {
    case "contradicted":
      return "Revise or remove this claim to align with retrieved source evidence, or cite authoritative counter-evidence.";
    case "insufficient_evidence":
      return "Qualify this claim with uncertainty language, remove unsupported precision, or run targeted research before publishing.";
    case "conflicting":
      return "Present both viewpoints explicitly and note that retrieved sources disagree on this point.";
    case "not_verifiable":
      return "Rephrase as a clearly labeled perspective or remove the unverifiable factual framing.";
    case "supported":
    default:
      return undefined;
  }
}

export class FactCheckValidationService {
  /**
   * Deterministically normalizes and validates raw LLM fact-check candidates
   * against the provided WP6.2 ResearchReport (if any) without making any LLM call.
   */
  public buildValidatedReport(params: {
    factCheckId: string;
    rawClaims: RawFactCheckClaimCandidate[];
    researchReport?: ResearchReport;
    maxClaims?: number;
    generatedAt?: string;
    extraWarnings?: string[];
  }): FactCheckReport {
    const sources: ResearchSource[] = params.researchReport?.sources ?? [];
    const sourceById = new Map<string, ResearchSource>();
    const usableSourceIds = new Set<string>();
    for (const s of sources) {
      sourceById.set(s.sourceId, s);
      if (hasUsableEvidenceContent(s)) {
        usableSourceIds.add(s.sourceId);
      }
    }

    const maxClaims = Math.min(params.maxClaims ?? MAX_FACT_CHECK_CLAIMS, MAX_FACT_CHECK_CLAIMS);
    const warnings: string[] = [...(params.extraWarnings ?? [])];
    const claims: FactCheckClaimResult[] = [];
    let excludedNonFactual = 0;

    for (const raw of params.rawClaims || []) {
      if (claims.length >= maxClaims) break;
      if (!raw || typeof raw.claimText !== "string") continue;

      const claimText = raw.claimText.trim().slice(0, MAX_CLAIM_TEXT_LEN);
      if (!claimText) continue;

      // Exclude non-factual text deterministically
      if (raw.isFactual === false || isNonFactualStatement(claimText)) {
        excludedNonFactual++;
        continue;
      }

      // Application-assigned deterministic claimId (NEVER trust LLM-supplied claimId)
      const claimId = `clm_${claims.length + 1}`;

      const rawCategory = typeof raw.category === "string" ? (raw.category as ClaimCategory) : undefined;
      const category: ClaimCategory =
        rawCategory && VALID_CATEGORIES.has(rawCategory) ? rawCategory : inferDefaultCategory(claimText);

      // Strip fabricated/unknown sourceIds
      const rawSourceIds = Array.isArray(raw.sourceIds) ? raw.sourceIds : [];
      const verifiedSourceIds: string[] = [];
      for (const sid of rawSourceIds) {
        if (typeof sid === "string" && sourceById.has(sid)) {
          if (!verifiedSourceIds.includes(sid)) verifiedSourceIds.push(sid);
        } else {
          warnings.push(`Claim ${claimId}: dropped fabricated or unknown sourceId "${String(sid).slice(0, 64)}".`);
        }
      }

      const rawCls = typeof raw.classification === "string" ? (raw.classification as FactCheckClassification) : undefined;
      let classification: FactCheckClassification =
        rawCls && VALID_CLASSIFICATIONS.has(rawCls) ? rawCls : "insufficient_evidence";

      const usableRefs = verifiedSourceIds.filter((id) => usableSourceIds.has(id));
      const failedRefs = verifiedSourceIds.filter((id) => sourceById.get(id)?.retrievalStatus === "failed");

      let uncertaintyNote =
        typeof raw.uncertaintyNote === "string" && raw.uncertaintyNote.trim()
          ? raw.uncertaintyNote.trim().slice(0, 400)
          : "";

      // Enforce deterministic evidence grounding rules
      if (classification === "supported" && usableRefs.length === 0) {
        classification = "insufficient_evidence";
        const reason =
          failedRefs.length > 0
            ? "Referenced source(s) failed retrieval; failed retrieval cannot support a claim."
            : "No retrieved source with usable evidence text supports this claim.";
        uncertaintyNote = uncertaintyNote || reason;
        warnings.push(`Claim ${claimId}: downgraded "supported" -> "insufficient_evidence" (${reason})`);
      } else if (classification === "contradicted" && usableRefs.length === 0) {
        classification = "insufficient_evidence";
        const reason =
          failedRefs.length > 0
            ? "Referenced source(s) failed retrieval; failed retrieval is not evidence of contradiction."
            : "No retrieved source with usable evidence text contradicts this claim.";
        uncertaintyNote = uncertaintyNote || reason;
        warnings.push(`Claim ${claimId}: downgraded "contradicted" -> "insufficient_evidence" (${reason})`);
      } else if (classification === "conflicting") {
        if (usableRefs.length < 2) {
          warnings.push(
            `Claim ${claimId}: marked "conflicting" with fewer than 2 usable retrieved sources (${usableRefs.length}).`
          );
        }
        uncertaintyNote =
          uncertaintyNote || "Retrieved sources present conflicting positions; human review required.";
      } else if (classification === "insufficient_evidence") {
        uncertaintyNote =
          uncertaintyNote ||
          (failedRefs.length > 0
            ? "Referenced source(s) failed retrieval; additional research is required."
            : "Insufficient retrieved evidence in ResearchReport to verify this claim.");
      } else if (classification === "not_verifiable") {
        uncertaintyNote =
          uncertaintyNote || "Claim cannot be objectively verified from external documentation.";
      } else {
        uncertaintyNote =
          uncertaintyNote || "Structurally grounded in retrieved source text; verify context before publication.";
      }

      const evidenceExplanation =
        typeof raw.evidenceExplanation === "string" && raw.evidenceExplanation.trim()
          ? raw.evidenceExplanation.trim().slice(0, MAX_EVIDENCE_EXPLANATION_LEN)
          : classification === "supported"
            ? `Grounded in retrieved source(s): ${usableRefs.join(", ")}.`
            : uncertaintyNote;

      const sectionHeading =
        typeof raw.sectionHeading === "string" && raw.sectionHeading.trim()
          ? raw.sectionHeading.trim().slice(0, 200)
          : undefined;

      const contextExcerpt =
        typeof raw.contextExcerpt === "string" && raw.contextExcerpt.trim()
          ? raw.contextExcerpt.trim().slice(0, MAX_CLAIM_CONTEXT_LEN)
          : undefined;

      const rawSuggestion =
        typeof raw.revisionSuggestion === "string" && raw.revisionSuggestion.trim()
          ? raw.revisionSuggestion.trim().slice(0, MAX_REVISION_SUGGESTION_LEN)
          : undefined;

      const revisionSuggestion =
        classification === "supported"
          ? undefined
          : rawSuggestion ?? defaultRevisionSuggestion(classification);

      claims.push({
        claimId,
        claimText,
        category,
        classification,
        sourceIds: verifiedSourceIds,
        evidenceExplanation,
        uncertaintyNote,
        ...(sectionHeading !== undefined && { sectionHeading }),
        ...(contextExcerpt !== undefined && { contextExcerpt }),
        ...(revisionSuggestion !== undefined && { revisionSuggestion }),
      });
    }

    if (excludedNonFactual > 0) {
      warnings.push(`Excluded ${excludedNonFactual} non-factual candidate(s) (opinions, recommendations, hypotheses, or transitions).`);
    }

    const counts: FactCheckCounts = {
      total: claims.length,
      supported: claims.filter((c) => c.classification === "supported").length,
      contradicted: claims.filter((c) => c.classification === "contradicted").length,
      insufficient_evidence: claims.filter((c) => c.classification === "insufficient_evidence").length,
      conflicting: claims.filter((c) => c.classification === "conflicting").length,
      not_verifiable: claims.filter((c) => c.classification === "not_verifiable").length,
    };

    const additionalResearchRequired =
      counts.insufficient_evidence > 0 ||
      counts.conflicting > 0 ||
      (counts.total > 0 && usableSourceIds.size === 0);

    const reviewRequired =
      counts.contradicted > 0 ||
      counts.insufficient_evidence > 0 ||
      counts.conflicting > 0 ||
      counts.not_verifiable > 0;

    let status: FactCheckStatus;
    if (counts.contradicted > 0) {
      status = "issues_found";
    } else if (counts.conflicting > 0 || counts.not_verifiable > 0) {
      status = "review_required";
    } else if (counts.insufficient_evidence > 0) {
      status = "insufficient_evidence";
    } else if (counts.supported > 0) {
      status = "verified";
    } else {
      status = "insufficient_evidence";
    }

    const recommendations: string[] = [];
    if (counts.contradicted > 0) {
      recommendations.push(`Resolve ${counts.contradicted} contradicted claim(s) before human approval.`);
    }
    if (counts.conflicting > 0) {
      recommendations.push(`Disclose conflicting source viewpoints for ${counts.conflicting} claim(s).`);
    }
    if (counts.insufficient_evidence > 0) {
      recommendations.push(`Run targeted research or qualify ${counts.insufficient_evidence} claim(s) lacking sufficient evidence.`);
    }
    if (counts.not_verifiable > 0) {
      recommendations.push(`Review ${counts.not_verifiable} non-verifiable claim(s) and reframe if needed.`);
    }
    if (recommendations.length === 0 && counts.supported > 0) {
      recommendations.push("All extracted factual claims are grounded in retrieved sources; proceed to human editorial review.");
    }

    const report: FactCheckReport = {
      schemaVersion: FACT_CHECK_REPORT_SCHEMA_VERSION,
      factCheckId: params.factCheckId,
      generatedAt: params.generatedAt ?? new Date().toISOString(),
      ...(params.researchReport?.researchId ? { researchId: params.researchReport.researchId } : {}),
      status,
      reviewRequired,
      additionalResearchRequired,
      counts,
      claims,
      warnings: warnings.slice(0, 30).map((w) => w.slice(0, 300)),
      recommendations: recommendations.slice(0, 15).map((r) => r.slice(0, 300)),
    };

    return this.validateReport(report, params.researchReport);
  }

  /**
   * Validates a FactCheckReport against Zod schema, unique claimIds, source
   * provenance (when ResearchReport is supplied), and the 64 KB byte ceiling.
   */
  public validateReport(raw: unknown, researchReport?: ResearchReport): FactCheckReport {
    const parsed = FactCheckReportSchema.parse(raw);

    const seenClaimIds = new Set<string>();
    const allSourceIds = researchReport ? new Set(researchReport.sources.map((s) => s.sourceId)) : null;
    const usableSourceIds = researchReport
      ? new Set(researchReport.sources.filter((s) => hasUsableEvidenceContent(s)).map((s) => s.sourceId))
      : null;

    for (const claim of parsed.claims) {
      if (seenClaimIds.has(claim.claimId)) {
        throw new Error(`FactCheckReport integrity error: duplicate claimId "${claim.claimId}".`);
      }
      seenClaimIds.add(claim.claimId);

      if (allSourceIds && usableSourceIds) {
        for (const sid of claim.sourceIds) {
          if (!allSourceIds.has(sid)) {
            throw new Error(
              `FactCheckReport integrity error: claim "${claim.claimId}" references unknown sourceId "${sid}".`
            );
          }
        }
        if (claim.classification === "supported" && !claim.sourceIds.some((id) => usableSourceIds.has(id))) {
          throw new Error(
            `FactCheckReport integrity error: claim "${claim.claimId}" is marked "supported" without a retrieved source containing usable evidence.`
          );
        }
        if (claim.classification === "contradicted" && !claim.sourceIds.some((id) => usableSourceIds.has(id))) {
          throw new Error(
            `FactCheckReport integrity error: claim "${claim.claimId}" is marked "contradicted" without a retrieved source containing usable evidence.`
          );
        }
      }
    }

    const bytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
    if (bytes > MAX_FACT_CHECK_REPORT_BYTES) {
      throw new Error(
        `FactCheckReport exceeds maximum payload size (${bytes} > ${MAX_FACT_CHECK_REPORT_BYTES} bytes).`
      );
    }

    return parsed;
  }
}

export const factCheckValidationService = new FactCheckValidationService();
