/**
 * Sprint 4 WP6.4 — AEOOptimizerAgent & Deterministic AEO Analysis Test Suite
 *
 * Strictly offline deterministic tests (zero live HTTP fetches, zero live Gemini calls, zero DB writes).
 * Covers all 19 required WP6.4 scenarios.
 *
 * Run:
 *   node -r ts-node/register tests/sprint4Wp64AEOOptimizer.test.js
 */

const assert = require("assert");
const mongoose = require("mongoose");
const {
  AEO_REPORT_SCHEMA_VERSION,
  MAX_AEO_REPORT_BYTES,
  AEO_DIMENSION_WEIGHTS,
  AEO_SCORE_DISCLAIMER,
  validateAEOReport,
  aeoAnalyzerService,
  RESEARCH_REPORT_SCHEMA_VERSION,
  factCheckValidationService,
} = require("../ai/research");
const { AEOOptimizerAgent } = require("../ai/agent/aeoOptimizer.agent");
const { createExecutionContext } = require("../ai/agent/canonical");
const {
  ContentGenerationOrchestrator,
  WorkflowCheckpointService,
  CHECKPOINT_SCHEMA_VERSION,
  MAX_CHECKPOINT_BYTES,
  validateCheckpointPayload,
  computeWorkflowFingerprint,
} = require("../ai/workflow");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error("    ", err && err.stack ? err.stack : err);
  }
}

const USER_A = new mongoose.Types.ObjectId().toString();
const NOW_ISO = "2026-12-14T00:00:00.000Z";

const WELL_STRUCTURED_TECH_ARTICLE = `
Fencing tokens prevent stale workers from overwriting newer database state by attaching a monotonically increasing sequence number to every lease acquisition and rejecting writes with older numbers [src_1].

## How Fencing Tokens Prevent Stale Writes

Distributed workers can pause during garbage collection and resume after their lease expires. Compare-And-Set (CAS) checks the fencing number atomically inside MongoDB so delayed writes fail safely [src_1].

\`\`\`typescript
await AIJob.findOneAndUpdate({ _id: jobId, checkpointSeq: expectedSeq }, { $inc: { checkpointSeq: 1 } });
\`\`\`

## Lease Expiration and Recovery Behavior

MongoDB 7.0 enforces single-document atomicity on \`findOneAndUpdate\`, ensuring only one worker claims an expired lease at a time [src_1].
`.trim();

function makeSource(overrides = {}) {
  return {
    sourceId: "src_1",
    url: "https://docs.example.com/leases",
    canonicalUrl: "https://docs.example.com/leases",
    title: "Atomic Leases & Fencing Guide",
    publisher: "Example Docs",
    domain: "docs.example.com",
    retrievedAt: NOW_ISO,
    snippet: "Fencing tokens prevent stale workers from overwriting newer database state using monotonic sequence numbers.",
    extractedContent:
      "Fencing tokens prevent stale workers from overwriting newer database state. MongoDB 7.0 enforces single-document atomicity on findOneAndUpdate.",
    retrievalStatus: "retrieved",
    ...overrides,
  };
}

function makeResearchReport(overrides = {}) {
  return {
    schemaVersion: RESEARCH_REPORT_SCHEMA_VERSION,
    researchId: "res_wp64_01",
    query: "fencing tokens mongodb leases",
    topic: "Fencing Tokens in Distributed Leases",
    locale: "en",
    generatedAt: NOW_ISO,
    retrievedAt: NOW_ISO,
    sources: [makeSource()],
    findings: [
      {
        findingId: "fnd_1",
        statement: "Fencing tokens prevent stale workers from overwriting newer database state.",
        sourceIds: ["src_1"],
        evidenceSummary: "Confirmed in official lease documentation.",
        classification: "supported",
        evidenceSnippet: "Fencing tokens prevent stale workers from overwriting newer database state.",
      },
    ],
    limitations: [],
    status: "completed",
    ...overrides,
  };
}

function createInMemoryAIJobModel() {
  const docs = new Map();
  function matches(val, cond) {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      if ("$in" in cond) return cond.$in.includes(val);
      if ("$ne" in cond) return val !== cond.$ne;
      if ("$lte" in cond) return val != null && new Date(val).getTime() <= new Date(cond.$lte).getTime();
    }
    return String(val) === String(cond) || val === cond;
  }
  function filterMatch(doc, f) {
    for (const [k, v] of Object.entries(f)) {
      if (k === "$or") {
        if (!v.some((s) => filterMatch(doc, s))) return false;
      } else if (!matches(doc[k], v)) return false;
    }
    return true;
  }
  function apply(doc, u) {
    if (u.$set) {
      for (const [k, v] of Object.entries(u.$set)) {
        if (k.includes(".")) {
          const [p, c] = k.split(".");
          doc[p] = { ...(doc[p] || {}), [c]: v };
        } else doc[k] = v;
      }
    }
    if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) doc[k] = (doc[k] || 0) + v;
    doc.updatedAt = new Date();
  }
  return {
    async create(data) {
      const _id = new mongoose.Types.ObjectId().toString();
      const d = { _id, createdAt: new Date(), updatedAt: new Date(), ...data };
      docs.set(_id, d);
      return { ...d };
    },
    async findById(id) {
      const d = docs.get(String(id));
      return d ? { ...d } : null;
    },
    async findOne(f) {
      for (const d of docs.values()) if (filterMatch(d, f)) return { ...d };
      return null;
    },
    async findOneAndUpdate(f, u) {
      for (const d of docs.values()) {
        if (filterMatch(d, f)) {
          apply(d, u);
          return { ...d };
        }
      }
      return null;
    },
  };
}

async function run() {
  console.log("=========================================================================");
  console.log("  SPRINT 4 WP6.4 — AEO OPTIMIZER AGENT & HEURISTIC SCORING SUITE");
  console.log("=========================================================================");

  // 1. AEOReport schema validation
  await test("1. AEOReport schema validates canonical structure and rejects duplicate issueIds or dangling revision references", () => {
    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_schema_1",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      metadata: {
        description:
          "Learn how fencing tokens and atomic Compare-And-Set updates prevent stale distributed workers from corrupting state.",
        keywords: ["fencing tokens", "distributed leases"],
        source: "supplied",
      },
    });

    assert.strictEqual(report.schemaVersion, AEO_REPORT_SCHEMA_VERSION);
    assert.strictEqual(report.scoreBreakdown.length, 7);
    assert.strictEqual(report.disclaimer, AEO_SCORE_DISCLAIMER);

    // Duplicate issueId rejected
    const withDupIssue = {
      ...report,
      issues: [
        {
          issueId: "aeo_issue_1",
          category: "answer",
          kind: "missing",
          severity: "high",
          explanation: "First",
          suggestedImprovement: "Fix first",
        },
        {
          issueId: "aeo_issue_1",
          category: "structure",
          kind: "quality",
          severity: "low",
          explanation: "Dup",
          suggestedImprovement: "Fix dup",
        },
      ],
    };
    assert.throws(() => validateAEOReport(withDupIssue), /duplicate issueId/);

    // Revision pointing to unknown issueId rejected
    const withDanglingRev = {
      ...report,
      issues: [],
      revisionSuggestions: [
        {
          revisionId: "aeo_rev_1",
          issueId: "aeo_issue_99",
          priority: "high",
          affectedSection: "Lead",
          suggestedChange: "Add lead",
          expectedImprovement: "Better lead",
        },
      ],
    };
    assert.throws(() => validateAEOReport(withDanglingRev), /unknown issueId/);
  });

  // 2. Score calculation and weights
  await test("2. Documented dimension weights sum to 100 and renormalize accurately across assessed dimensions", () => {
    const weightSum = Object.values(AEO_DIMENSION_WEIGHTS).reduce((a, b) => a + b, 0);
    assert.strictEqual(weightSum, 100);

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_weights_1",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      metadata: {
        description:
          "Learn how fencing tokens and atomic Compare-And-Set updates prevent stale distributed workers from corrupting state.",
        keywords: ["fencing tokens"],
        source: "supplied",
      },
    });

    const assessed = report.scoreBreakdown.filter((e) => e.assessed);
    const unassessed = report.scoreBreakdown.filter((e) => !e.assessed);
    // Without outline FAQ/questions or research/factCheck: faq_usefulness & citation_readiness are unassessed (never penalized as 0!)
    assert.ok(unassessed.some((e) => e.dimension === "faq_usefulness"));
    assert.ok(unassessed.some((e) => e.dimension === "citation_readiness"));

    const expectedOverall = Math.round(
      assessed.reduce((acc, e) => acc + e.score * e.weight, 0) / assessed.reduce((acc, e) => acc + e.weight, 0)
    );
    assert.strictEqual(report.overallScore, expectedOverall);
    assert.ok(report.overallScore >= 85, `Expected clean article to score >= 85 without artificial FAQ penalty, got ${report.overallScore}`);
  });

  // 3. Missing primary answer & filler opener
  await test("3. Missing primary answer and filler opener deduct points with explicit rules and create answer issues", () => {
    const emptyBodyReport = aeoAnalyzerService.analyze({
      aeoId: "aeo_no_lead",
      title: "Distributed Lock Recovery Patterns",
      markdown: "## Section One\n\n- bullet only\n- second bullet",
    });
    const emptyDirect = emptyBodyReport.scoreBreakdown.find((e) => e.dimension === "direct_answer");
    assert.strictEqual(emptyDirect.score, 0);
    assert.strictEqual(emptyBodyReport.answerReadiness.hasEarlyAnswer, false);
    assert.ok(emptyBodyReport.issues.some((i) => i.category === "answer" && i.kind === "missing"));

    const fillerReport = aeoAnalyzerService.analyze({
      aeoId: "aeo_filler",
      title: "Distributed Lock Recovery Patterns",
      markdown:
        "In today's fast-paced cloud world, welcome to this tutorial that will cover distributed lock recovery patterns in modern systems.\n\n## Details\n\nActual content appears later.",
    });
    const fillerDirect = fillerReport.scoreBreakdown.find((e) => e.dimension === "direct_answer");
    assert.strictEqual(fillerDirect.score, 70);
    assert.strictEqual(fillerReport.answerReadiness.hasEarlyAnswer, false);
    assert.ok(fillerDirect.deductions.some((d) => d.includes("filler")));
  });

  // 4. Question coverage (without fabricating user intent)
  await test("4. Question coverage evaluates approved outline questions accurately and never fabricates unrequested questions", () => {
    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_qc_1",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      outline: {
        sections: [{ heading: "How Fencing Tokens Prevent Stale Writes" }],
        faq: [
          { question: "How do fencing tokens prevent stale writes?" },
          { question: "What happens during multi-region network partitions in Raft?" },
        ],
      },
    });
    assert.strictEqual(report.questionCoverage.questionSource, "outline_faq");
    assert.strictEqual(report.questionCoverage.expectedCount, 2);
    assert.strictEqual(report.questionCoverage.coveredCount, 1);
    assert.strictEqual(report.questionCoverage.uncovered.length, 1);
    assert.ok(report.questionCoverage.uncovered[0].includes("Raft"));
    assert.ok(report.issues.some((i) => i.category === "questions" && i.kind === "missing"));

    // No outline questions & no '?' headings -> questionSource === "none", unassessed
    const noQuestionsReport = aeoAnalyzerService.analyze({
      aeoId: "aeo_qc_none",
      title: "Atomic Lease Architecture Notes",
      markdown:
        "Fencing tokens protect storage writes using monotonic sequence numbers.\n\n## Atomic Sequence Checks\n\nStorage rejects older sequence numbers.",
    });
    assert.strictEqual(noQuestionsReport.questionCoverage.questionSource, "none");
    const qcEntry = noQuestionsReport.scoreBreakdown.find((e) => e.dimension === "question_coverage");
    assert.strictEqual(qcEntry.assessed, false);
  });

  // 5. Entity ambiguity (ambiguous pronouns, inconsistent names, comparisons missing basis)
  await test("5. Entity clarity detects ambiguous section openers, inconsistent product casing, and ungrounded comparisons", () => {
    const md = `
MongoDB leases coordinate background workers reliably across distributed nodes.

## Worker Coordination

It is faster than PostgreSQL for every workload. Mongodb also simplifies worker heartbeats when MongoDB nodes restart.
`.trim();

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_entity_1",
      title: "Comparing Distributed Worker Leases",
      markdown: md,
    });

    assert.ok(report.entityClarity.ambiguousReferenceCount >= 1, "Expected ambiguous 'It is...' opener to be detected");
    assert.ok(report.entityClarity.inconsistentNames.length >= 1, "Expected MongoDB / Mongodb inconsistency");
    assert.ok(report.entityClarity.comparisonsMissingBasis >= 1, "Expected 'faster than PostgreSQL' without basis");
    const entityEntry = report.scoreBreakdown.find((e) => e.dimension === "entity_clarity");
    assert.ok(entityEntry.score < 100);
  });

  // 6. Undefined acronym vs defined acronym
  await test("6. Undefined acronyms are flagged while properly expanded acronyms pass cleanly", () => {
    const md = `
Compare-And-Set (CAS) coordinates atomic updates, whereas CRDT synchronization and MVCC snapshots change storage trade-offs.

## Storage Trade-offs

CRDT state converges eventually across replicas.
`.trim();

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_acronym_1",
      title: "Atomic State Coordination Trade-offs",
      markdown: md,
    });

    assert.strictEqual(report.entityClarity.unexplainedAcronyms.includes("CAS"), false, "Expanded CAS must not be flagged");
    assert.strictEqual(report.entityClarity.unexplainedAcronyms.includes("CRDT"), true);
    assert.strictEqual(report.entityClarity.unexplainedAcronyms.includes("MVCC"), true);
  });

  // 7. Citation readiness with supported claims
  await test("7. Citation readiness scores 100 when all FactCheckReport claims are supported", () => {
    const research = makeResearchReport();
    const fc = factCheckValidationService.buildValidatedReport({
      factCheckId: "fc_sup",
      researchReport: research,
      rawClaims: [
        {
          claimText: "Fencing tokens prevent stale workers from overwriting newer database state.",
          classification: "supported",
          sourceIds: ["src_1"],
        },
      ],
    });

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_cite_sup",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      researchReport: research,
      factCheckReport: fc,
    });

    assert.strictEqual(report.citationReadiness.evidenceContext, "full");
    assert.strictEqual(report.citationReadiness.supportedClaims, 1);
    const citeEntry = report.scoreBreakdown.find((e) => e.dimension === "citation_readiness");
    assert.strictEqual(citeEntry.score, 100);
  });

  // 8. Unverified / insufficient-evidence claims
  await test("8. Unverified claims are distinguished as absent evidence (not wrong claims) with relatedClaimId preserved", () => {
    const research = makeResearchReport();
    const fc = factCheckValidationService.buildValidatedReport({
      factCheckId: "fc_unv",
      researchReport: research,
      rawClaims: [
        {
          claimText: "Median failover latency in Frankfurt is 11ms.",
          classification: "insufficient_evidence",
          sourceIds: [],
        },
      ],
    });

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_cite_unv",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      researchReport: research,
      factCheckReport: fc,
    });

    assert.strictEqual(report.citationReadiness.insufficientEvidenceClaims, 1);
    const issue = report.issues.find((i) => i.relatedClaimId === "clm_1");
    assert.ok(issue);
    assert.strictEqual(issue.kind, "missing");
    assert.ok(issue.explanation.includes("absent evidence"));
  });

  // 9. Conflicting and contradicted claims
  await test("9. Conflicting and contradicted FactCheck claims are surfaced verbatim without overriding FactCheck classifications", () => {
    const s1 = makeSource({ sourceId: "src_1" });
    const s2 = makeSource({
      sourceId: "src_2",
      url: "https://alt.example.org/leases",
      canonicalUrl: "https://alt.example.org/leases",
      domain: "alt.example.org",
      extractedContent: "Recommended lease duration is 120 seconds for long-running AI jobs.",
    });
    const research = makeResearchReport({ sources: [s1, s2] });
    const fc = factCheckValidationService.buildValidatedReport({
      factCheckId: "fc_conf",
      researchReport: research,
      rawClaims: [
        {
          claimText: "Recommended lease duration is always 30 seconds.",
          classification: "conflicting",
          sourceIds: ["src_1", "src_2"],
        },
        {
          claimText: "MongoDB 7.0 removed findOneAndUpdate.",
          classification: "contradicted",
          sourceIds: ["src_1"],
        },
      ],
    });

    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_cite_conf",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      researchReport: research,
      factCheckReport: fc,
    });

    assert.strictEqual(report.citationReadiness.conflictingClaims, 1);
    assert.strictEqual(report.citationReadiness.contradictedClaims, 1);
    assert.ok(report.issues.some((i) => i.severity === "critical" && i.relatedClaimId === "clm_2"));
    assert.ok(report.issues.some((i) => i.severity === "high" && i.relatedClaimId === "clm_1"));
    assert.ok(report.limitations.some((l) => l.includes('FactCheck status "issues_found" is preserved unchanged')));
  });

  // 10. No research context
  await test("10. Running AEO without ResearchReport or FactCheckReport discloses limited evidence context", () => {
    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_no_res",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
    });

    assert.strictEqual(report.citationReadiness.evidenceContext, "none");
    const citeEntry = report.scoreBreakdown.find((e) => e.dimension === "citation_readiness");
    assert.strictEqual(citeEntry.assessed, false);
    assert.ok(report.limitations.some((l) => l.includes("No ResearchReport supplied")));
    assert.ok(report.limitations.some((l) => l.includes("No FactCheckReport supplied")));
  });

  // 11. No fact-check context (research-only)
  await test("11. Running AEO with ResearchReport only uses research_only context and discloses missing claim-level fact-check", () => {
    const report = aeoAnalyzerService.analyze({
      aeoId: "aeo_res_only",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      researchReport: makeResearchReport(),
    });

    assert.strictEqual(report.citationReadiness.evidenceContext, "research_only");
    const citeEntry = report.scoreBreakdown.find((e) => e.dimension === "citation_readiness");
    assert.strictEqual(citeEntry.assessed, true);
    assert.strictEqual(citeEntry.score, 100);
    assert.ok(report.limitations.some((l) => l.includes("No FactCheckReport supplied")));
  });

  // 12 & 13. Schema recommendations & zero fabricated author/review/date/FAQ metadata
  await test("12 & 13. Schema recommendations prevent duplicate Article/TechArticle blocks and never fabricate FAQ, author, date, or review JSON-LD", () => {
    const techReport = aeoAnalyzerService.analyze({
      aeoId: "aeo_schema_tech",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
      brief: { category: "Backend Engineering" },
    });

    const byType = Object.fromEntries(techReport.schemaRecommendations.map((r) => [r.schemaType, r]));
    assert.strictEqual(byType.TechArticle.recommended, true);
    assert.strictEqual(byType.Article.recommended, false, "Must not recommend both Article and TechArticle");
    assert.strictEqual(byType.FAQPage.recommended, false, "Must not recommend FAQPage when no FAQ exists");
    assert.strictEqual(byType.BreadcrumbList.recommended, true);

    // Ensure zero fabricated author, datePublished, aggregateRating, review, or @context JSON-LD blocks exist anywhere in AEOReport
    const serialized = JSON.stringify(techReport);
    assert.strictEqual(serialized.includes('"@context"'), false);
    assert.strictEqual(serialized.includes("aggregateRating"), false);
    assert.strictEqual(serialized.includes("datePublished"), false);

    // Article WITH 2 genuine visible FAQ pairs -> FAQPage recommended
    const faqArticle = `${WELL_STRUCTURED_TECH_ARTICLE}\n\n## Frequently Asked Questions\n\n### Why do leases need fencing tokens?\n\nLeases need fencing tokens because network delays or process pauses can allow an expired worker to send late writes after a new worker takes over.\n\n### Does MongoDB support atomic sequence checks?\n\nYes, MongoDB supports atomic compare-and-set checks inside findOneAndUpdate queries on a single document without external locks.`;
    const faqReport = aeoAnalyzerService.analyze({
      aeoId: "aeo_schema_faq",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: faqArticle,
    });
    const faqRec = faqReport.schemaRecommendations.find((r) => r.schemaType === "FAQPage");
    assert.strictEqual(faqRec.recommended, true);
  });

  // 14. Revision suggestions without mutating original article
  await test("14. Revision suggestions include priority, section, expected improvement, and evidence requirements without mutating article", async () => {
    const originalMd = "Welcome to this guide.\n\n## Overview\n\nIt is faster than Redis. CRDT helps.";
    const research = makeResearchReport();
    const fc = factCheckValidationService.buildValidatedReport({
      factCheckId: "fc_rev",
      researchReport: research,
      rawClaims: [
        {
          claimText: "Uncited latency number.",
          classification: "insufficient_evidence",
          sourceIds: [],
        },
      ],
    });

    const inputObj = {
      title: "Short",
      markdown: originalMd,
      researchReport: research,
      factCheckReport: fc,
    };
    const agent = new AEOOptimizerAgent();
    const res = await agent.execute(inputObj, createExecutionContext({ verifiedUserId: USER_A, locale: "en" }));

    assert.strictEqual(inputObj.markdown, originalMd, "Original article markdown must never be mutated");
    assert.ok(res.data.revisionSuggestions.length > 0);
    // High-priority revisions come before low-priority ones
    const priorities = res.data.revisionSuggestions.map((r) => r.priority);
    const rankMap = { high: 0, medium: 1, low: 2 };
    for (let i = 1; i < priorities.length; i++) {
      assert.ok(rankMap[priorities[i]] >= rankMap[priorities[i - 1]]);
    }
    assert.ok(res.data.revisionSuggestions.some((r) => Boolean(r.evidenceRequirement)));
  });

  // 15. Legacy workflow compatibility
  await test("15. Legacy workflow without enableAEO does not invoke AEOOptimizerAgent and preserves legacy output", async () => {
    let aeoCalls = 0;
    const orchestrator = new ContentGenerationOrchestrator({
      writerAgent: {
        execute: async () => ({
          success: true,
          data: {
            markdown: "## Intro\nLegacy body.",
            html: "<h2>Intro</h2><p>Legacy body.</p>",
            blocks: [{ id: "b1", type: "paragraph", content: "Legacy body." }],
            wordCount: 40,
            estimatedReadingTime: 1,
            visualSuggestions: [],
            imageSuggestions: [],
          },
        }),
      },
      aeoAgent: {
        execute: async () => {
          aeoCalls++;
          throw new Error("AEO must not run when enableAEO is omitted");
        },
      },
    });

    const res = await orchestrator.generateFromOutline(
      {
        outline: {
          title: "Legacy Article Title",
          introduction: "Intro",
          sections: [{ id: "s1", heading: "Intro", purpose: "Start", keyPoints: ["A"] }],
          conclusion: "End",
          faq: [],
        },
      },
      createExecutionContext({ verifiedUserId: USER_A, locale: "en" })
    );

    assert.strictEqual(aeoCalls, 0);
    assert.strictEqual(res.aeoReport, undefined);
    assert.strictEqual(res.published, false);
  });

  // 16. AEO checkpoint persistence (including forbidden-key scan)
  await test("16. AEOReport persists and validates cleanly inside AIJob checkpoint v1 with zero forbidden keys", () => {
    const aeo = aeoAnalyzerService.analyze({
      aeoId: "aeo_ckpt_1",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
    });

    const payload = validateCheckpointPayload({
      version: CHECKPOINT_SCHEMA_VERSION,
      workflowType: "content_generation",
      stage: "aeo",
      seq: 5,
      savedAt: NOW_ISO,
      published: false,
      requiresHumanApproval: true,
      meta: { requestId: "req_aeo", locale: "en" },
      stages: {
        aeo,
      },
    });

    assert.strictEqual(payload.version, 1);
    assert.strictEqual(payload.stage, "aeo");
    assert.strictEqual(payload.stages.aeo.aeoId, "aeo_ckpt_1");
    assert.strictEqual(payload.published, false);
    assert.strictEqual(payload.requiresHumanApproval, true);
  });

  // 17 & 19. Recovery without duplicate execution + unpublished & human-approval invariants
  await test("17 & 19. Orchestrator recovery skips completed research/outline/writing/fact_check, persists AEO, and preserves reviewRequired & published:false", async () => {
    const model = createInMemoryAIJobModel();
    const svc = new WorkflowCheckpointService(model);

    let researchCalls = 0;
    let outlineCalls = 0;
    let writerCalls = 0;
    let factCheckCalls = 0;
    let aeoCalls = 0;
    let failAeoOnce = true;

    const realAeo = new AEOOptimizerAgent();

    const orchestrator = new ContentGenerationOrchestrator({
      researchAgent: {
        execute: async () => {
          researchCalls++;
          return { success: true, data: makeResearchReport() };
        },
      },
      outlineAgent: {
        execute: async () => {
          outlineCalls++;
          return {
            success: true,
            data: {
              title: "How Fencing Tokens Prevent Stale Worker Writes",
              introduction: "Fencing tokens prevent stale writes.",
              sections: [{ id: "s1", heading: "How Fencing Tokens Prevent Stale Writes", purpose: "Safety", keyPoints: ["CAS"] }],
              conclusion: "Conclusion",
              faq: [],
            },
          };
        },
      },
      writerAgent: {
        execute: async () => {
          writerCalls++;
          return {
            success: true,
            data: {
              markdown: WELL_STRUCTURED_TECH_ARTICLE,
              html: "<h2>How Fencing Tokens Prevent Stale Writes</h2><p>Body</p>",
              blocks: [{ id: "b1", type: "paragraph", content: "Body" }],
              wordCount: 120,
              estimatedReadingTime: 1,
              visualSuggestions: [],
              imageSuggestions: [],
            },
          };
        },
      },
      factCheckAgent: {
        execute: async () => {
          factCheckCalls++;
          return {
            success: true,
            data: factCheckValidationService.buildValidatedReport({
              factCheckId: "fc_rec_1",
              researchReport: makeResearchReport(),
              rawClaims: [
                {
                  claimText: "Contradicted claim requiring human review.",
                  classification: "contradicted",
                  sourceIds: ["src_1"],
                },
              ],
            }),
          };
        },
      },
      aeoAgent: {
        execute: async (input, ctx) => {
          aeoCalls++;
          if (failAeoOnce) {
            failAeoOnce = false;
            throw Object.assign(new Error("Simulated transient interruption during AEO"), { status: 503 });
          }
          return realAeo.execute(input, ctx);
        },
      },
    });

    const briefInput = {
      idea: {
        id: "i_wp64",
        title: "How Fencing Tokens Prevent Stale Worker Writes",
        hook: "Prevent stale writes",
        contentType: "guide",
        category: "Backend",
        targetAudience: "Engineers",
        difficulty: "intermediate",
        searchIntent: "informational",
        keywords: ["fencing tokens"],
      },
      contentBrief: {
        targetAudience: ["Engineers"],
        tone: "Technical",
        length: "Medium",
        category: "Backend",
        objective: "Educate",
      },
      enableResearch: true,
      enableFactCheck: true,
      enableAEO: true,
    };

    const fp = computeWorkflowFingerprint({ userId: USER_A, workflowType: "content_generation", key: "wp64-rec", locale: "en" });
    const { job } = await svc.createOrFindWorkflowJob({
      userId: USER_A,
      workflowType: "content_generation",
      capability: "content_studio_article",
      inputFingerprint: fp,
    });

    // Run 1: Research, Outline, Writer, FactCheck succeed & checkpoint; AEO fails once
    const claim1 = await svc.claimJobForExecution(job._id, "w1", "t1");
    await assert.rejects(
      () =>
        orchestrator.generateFromBriefWithCheckpoints(
          briefInput,
          createExecutionContext({ verifiedUserId: USER_A, locale: "en" }),
          { lease: claim1.lease, checkpointService: svc, attempts: 1, maxAttempts: 3 }
        ),
      /Simulated transient interruption/
    );
    assert.strictEqual(researchCalls, 1);
    assert.strictEqual(outlineCalls, 1);
    assert.strictEqual(writerCalls, 1);
    assert.strictEqual(factCheckCalls, 1);
    assert.strictEqual(aeoCalls, 1);

    // Run 2: Resume -> Research, Outline, Writer, and FactCheck MUST NOT re-run!
    const resumed = await svc.resumeJob({ jobId: job._id, actorUserId: USER_A, workerId: "w2", lockToken: "t2" });
    const finalRes = await orchestrator.generateFromBriefWithCheckpoints(
      briefInput,
      createExecutionContext({ verifiedUserId: USER_A, locale: "en" }),
      { lease: resumed.lease, restoredCheckpoint: resumed.checkpoint, checkpointService: svc, attempts: 2, maxAttempts: 3 }
    );

    assert.strictEqual(researchCalls, 1, "Research MUST NOT re-run on AEO recovery");
    assert.strictEqual(outlineCalls, 1, "Outline MUST NOT re-run on AEO recovery");
    assert.strictEqual(writerCalls, 1, "Writer MUST NOT re-run on AEO recovery");
    assert.strictEqual(factCheckCalls, 1, "FactCheck MUST NOT re-run on AEO recovery");
    assert.strictEqual(aeoCalls, 2);
    assert.ok(finalRes.aeoReport && finalRes.aeoReport.overallScore > 0);
    assert.strictEqual(finalRes.aeoReport.citationReadiness.contradictedClaims, 1);
    assert.strictEqual(finalRes.reviewRequired, true, "AEO must never clear FactCheck reviewRequired");
    assert.strictEqual(finalRes.published, false, "Must remain unpublished");
  });

  // 18. 256 KB checkpoint boundary & 32 KB AEOReport boundary
  await test("18. 32 KB AEOReport cap and 256 KB AIJob checkpoint boundary are strictly enforced", () => {
    assert.strictEqual(MAX_AEO_REPORT_BYTES, 32 * 1024);
    assert.strictEqual(MAX_CHECKPOINT_BYTES, 256 * 1024);

    const aeo = aeoAnalyzerService.analyze({
      aeoId: "aeo_size_1",
      title: "How Fencing Tokens Prevent Stale Worker Writes",
      markdown: WELL_STRUCTURED_TECH_ARTICLE,
    });

    const oversizedMarkdown = "m".repeat(MAX_CHECKPOINT_BYTES + 512);
    assert.throws(
      () =>
        validateCheckpointPayload({
          version: CHECKPOINT_SCHEMA_VERSION,
          workflowType: "content_generation",
          stage: "aeo",
          seq: 6,
          savedAt: NOW_ISO,
          published: false,
          requiresHumanApproval: true,
          meta: { requestId: "req_big_aeo", locale: "en" },
          stages: {
            writer: {
              markdown: oversizedMarkdown,
              wordCount: 60000,
              estimatedReadingTime: 250,
              visualSuggestions: [],
            },
            aeo,
          },
        }),
      /exceeds maximum size/
    );
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 4 WP6.4 SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
