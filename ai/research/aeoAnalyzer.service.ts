// =============================================================================
//  DETERMINISTIC AEO ANALYZER (Sprint 4 WP6.4)
//  ai/research/aeoAnalyzer.service.ts
//
//  Pure, zero-LLM, zero-network analysis of article Markdown for answer-engine
//  readiness. Never mutates the article, never emits JSON-LD, never judges
//  factual truth (that is FactCheckAgent's responsibility), never invents
//  citations, authors, dates, ratings or entity facts.
//
//  SCORING (documented; weights in AEO_DIMENSION_WEIGHTS, sum = 100)
//  ------------------------------------------------------------------
//  overallScore = round( Σ(score_d * weight_d) / Σ(weight_d) ), summed over
//  ASSESSED dimensions only. A dimension is "unassessed" when the needed
//  input does not exist (e.g. no FAQ requested and none written, no
//  FactCheckReport). Unassessed dimensions are excluded and disclosed in
//  `limitations`; they are never silently scored as 0 or 100.
//
//  Each dimension starts at 100 and loses explicit, listed deductions
//  (see `deductions[]`). There is NO reward for keyword density, and FAQ
//  sections are never required unless the approved outline asked for them.
// =============================================================================

import { hasUsableEvidenceContent, type ResearchReport } from "./evidence.schema";
import type { FactCheckReport } from "./factCheck.schema";
import {
  AEO_DIMENSION_WEIGHTS,
  AEO_REPORT_SCHEMA_VERSION,
  AEO_SCORE_DISCLAIMER,
  MAX_AEO_ISSUES,
  MAX_AEO_REVISIONS,
  validateAEOReport,
  type AEODimension,
  type AEOIssue,
  type AEOReport,
  type AEORevisionSuggestion,
  type AEOSchemaRecommendation,
  type AEOScoreEntry,
} from "./aeo.schema";

export interface AEOAnalysisInput {
  readonly aeoId: string;
  readonly markdown: string;
  readonly title: string;
  readonly generatedAt?: string;
  readonly brief?: {
    readonly objective?: string;
    readonly category?: string;
    readonly targetAudience?: readonly string[];
  };
  readonly outline?: {
    readonly faq?: ReadonlyArray<{ readonly question: string }>;
    readonly sections?: ReadonlyArray<{ readonly heading: string }>;
  };
  readonly researchReport?: ResearchReport;
  readonly factCheckReport?: FactCheckReport;
  readonly metadata?: {
    readonly description?: string;
    readonly keywords?: readonly string[];
    readonly source?: "derived" | "supplied";
  };
}

interface Section {
  heading: string;
  level: number;
  body: string;
}

const DIMENSION_LABEL: Record<AEODimension, string> = {
  direct_answer: "Direct answer",
  question_coverage: "Question coverage",
  structure: "Heading structure",
  entity_clarity: "Entity clarity",
  citation_readiness: "Citation readiness",
  faq_usefulness: "FAQ usefulness",
  metadata_readiness: "Metadata readiness",
};

const DIMENSION_RULE: Record<AEODimension, string> = {
  direct_answer:
    "100 minus: filler opener (30), lead over 90 words (25), lead under 8 words (40); 0 if no body paragraph.",
  question_coverage:
    "100 * covered/expected, where expected questions come ONLY from the approved outline FAQ/question headings, a '?' objective, or question-style headings actually written.",
  structure:
    "100 minus: <2 H2 in 300+ word article (35), generic headings (up to 30), skipped levels (10 each, max 20), 400+ word unbroken sections (10 each, max 20), duplicate headings (10).",
  entity_clarity:
    "100 minus: undefined acronym (12 each, max 36), ambiguous section opener (10 each, max 30), inconsistent name spelling (15 each, max 30), comparison without stated basis (8 each, max 24).",
  citation_readiness:
    "With FactCheckReport: 100 * supported/total claims. Research only: 20 (no visible citations) or 60 (citations visible) + 40 * supported research findings ratio. Otherwise unassessed.",
  faq_usefulness:
    "Assessed only if the outline requested FAQ or the article has an FAQ section. 100 * useful answers (15-150 words) / pairs, minus 10 per duplicate question; 0 if requested but absent.",
  metadata_readiness:
    "Title present (25) + title 20-70 chars (20) + description present (25) + description 70-160 chars (20) + at least one keyword (10).",
};

const GENERIC_HEADING = /^(introduction|intro|overview|conclusion|summary|details|misc|more|section\s*\d+|untitled|giới thiệu|tổng quan|kết luận)$/i;
const FILLER_OPENER =
  /^(in today'?s|in this (article|post|guide|tutorial)|welcome to|this (article|post|guide|tutorial) (will|covers|explains|shows)|trong bài viết|chào mừng)/i;
const QUESTION_START = /^(what|why|how|when|where|which|who|can|does|do|is|are|should|cách|tại sao|làm thế nào|khi nào)\b/i;
const FAQ_HEADING = /\b(faq|frequently asked|common questions|câu hỏi thường gặp)\b/i;
const COMMON_ACRONYMS = new Set([
  "HTML", "CSS", "HTTP", "HTTPS", "URL", "URI", "API", "JSON", "XML", "SQL", "UI", "UX", "ID", "OK",
  "FAQ", "PDF", "CPU", "GPU", "RAM", "USB", "CLI", "SEO", "AI", "US", "UK", "EU", "TV", "PC", "IT",
  "OS", "IP", "DNS", "TCP", "UDP", "SSH", "TLS", "SSL", "AM", "PM", "UTC", "VS", "II", "III", "IV",
]);
const STOPWORDS = new Set([
  "what", "which", "when", "where", "does", "with", "that", "this", "from", "have", "your", "about",
  "should", "would", "could", "there", "their", "into", "will", "than", "then", "they", "them",
]);

function stripCodeBlocks(md: string): { text: string; hasCode: boolean } {
  const hasCode = /```/.test(md);
  return { text: md.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " "), hasCode };
}

function stripInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[*_~>#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

function parseSections(text: string): { sections: Section[]; preamble: string } {
  const lines = text.split(/\r?\n/);
  const sections: Section[] = [];
  let preamble: string[] = [];
  let current: { heading: string; level: number; lines: string[] } | null = null;
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      if (current) sections.push({ heading: current.heading, level: current.level, body: current.lines.join("\n").trim() });
      current = { heading: stripInline(m[2] as string), level: (m[1] as string).length, lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) sections.push({ heading: current.heading, level: current.level, body: current.lines.join("\n").trim() });
  return { sections, preamble: preamble.join("\n").trim() };
}

function firstParagraph(text: string): string {
  for (const block of text.split(/\n\s*\n/)) {
    const cleaned = block.trim();
    if (!cleaned) continue;
    if (/^(#{1,6}\s|[-*+]\s|\d+\.\s|\|)/.test(cleaned)) continue;
    return stripInline(cleaned);
  }
  return "";
}

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^a-z0-9à-ỹ]+/i)) {
    if (w.length > 3 && !STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function overlap(question: string, text: string): number {
  const q = tokens(question);
  if (q.size === 0) return 0;
  const t = tokens(text);
  let hit = 0;
  for (const w of q) if (t.has(w)) hit++;
  return hit / q.size;
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

interface FaqPair {
  question: string;
  answer: string;
}

function extractFaqPairs(sections: Section[]): { hasFaqSection: boolean; pairs: FaqPair[] } {
  const idx = sections.findIndex((s) => FAQ_HEADING.test(s.heading));
  if (idx < 0) return { hasFaqSection: false, pairs: [] };
  const faq = sections[idx] as Section;
  const pairs: FaqPair[] = [];
  for (let i = idx + 1; i < sections.length; i++) {
    const s = sections[i] as Section;
    if (s.level <= faq.level) break;
    pairs.push({ question: s.heading, answer: stripInline(s.body) });
  }
  if (pairs.length === 0) {
    const lines = faq.body.split(/\r?\n/);
    let q: string | null = null;
    let a: string[] = [];
    const flush = () => {
      if (q) pairs.push({ question: q, answer: stripInline(a.join(" ")) });
      q = null;
      a = [];
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const plain = stripInline(line);
      if (plain.endsWith("?") && wordCount(plain) <= 25) {
        flush();
        q = plain;
      } else if (q) {
        a.push(line);
      }
    }
    flush();
  }
  return { hasFaqSection: true, pairs };
}

export class AEOAnalyzerService {
  public analyze(input: AEOAnalysisInput): AEOReport {
    const { text: body, hasCode } = stripCodeBlocks(input.markdown);
    const { sections, preamble } = parseSections(body);
    const plainBodyWords = wordCount(stripInline(body));
    const issues: AEOIssue[] = [];
    const strengths: string[] = [];
    const limitations: string[] = [];
    let truncatedIssues = false;

    const addIssue = (i: Omit<AEOIssue, "issueId">): string | undefined => {
      if (issues.length >= MAX_AEO_ISSUES) {
        truncatedIssues = true;
        return undefined;
      }
      const issueId = `aeo_issue_${issues.length + 1}`;
      issues.push({ issueId, ...i });
      return issueId;
    };

    // ── Lead / direct answer ────────────────────────────────────────────────
    const leadSource = preamble && firstParagraph(preamble) ? preamble : sections.map((s) => s.body).join("\n\n");
    const lead = firstParagraph(leadSource);
    const leadWords = wordCount(lead);
    const filler = lead.length > 0 && FILLER_OPENER.test(lead);
    const directDeductions: string[] = [];
    let directScore = 100;
    if (!lead) {
      directScore = 0;
      directDeductions.push("No body paragraph found: primary answer is missing (-100)");
      addIssue({
        category: "answer",
        kind: "missing",
        severity: "high",
        explanation: "The article has no introductory paragraph that can serve as a direct answer.",
        suggestedImprovement: "Add a 1-3 sentence lead that answers the article's primary question before deeper detail.",
      });
    } else {
      if (filler) {
        directScore -= 30;
        directDeductions.push("Lead opens with filler instead of the answer (-30)");
        addIssue({
          category: "answer",
          kind: "quality",
          severity: "medium",
          explanation: "The opening sentence is introductory filler rather than a direct answer.",
          location: "Lead paragraph",
          excerpt: clip(lead, 200),
          suggestedImprovement: "Rewrite the first sentence to state the answer or definition directly.",
        });
      }
      if (leadWords > 90) {
        directScore -= 25;
        directDeductions.push(`Lead is ${leadWords} words, over the 90-word concise limit (-25)`);
        addIssue({
          category: "answer",
          kind: "quality",
          severity: "medium",
          explanation: "The lead is too long to work as a concise standalone answer.",
          location: "Lead paragraph",
          excerpt: clip(lead, 200),
          suggestedImprovement: "Condense the answer to under 90 words and move supporting detail below it.",
        });
      } else if (leadWords < 8) {
        directScore -= 40;
        directDeductions.push(`Lead is only ${leadWords} words, too short to answer (-40)`);
        addIssue({
          category: "answer",
          kind: "missing",
          severity: "medium",
          explanation: "The first paragraph is too short to contain a meaningful answer.",
          location: "Lead paragraph",
          excerpt: clip(lead, 200),
          suggestedImprovement: "Expand the lead into a complete, self-contained answer sentence or two.",
        });
      }
    }
    const hasEarlyAnswer = lead.length > 0 && leadWords >= 8 && !filler;
    const hasConciseLead = hasEarlyAnswer && leadWords <= 90;

    // ── Structure ───────────────────────────────────────────────────────────
    const contentHeadings = sections.filter((s) => s.level >= 2);
    const h2Count = sections.filter((s) => s.level === 2).length;
    const genericCount = contentHeadings.filter((s) => GENERIC_HEADING.test(s.heading.trim())).length;
    const genericRatio = contentHeadings.length ? genericCount / contentHeadings.length : 0;
    const structDeductions: string[] = [];
    let structScore = 100;
    if (plainBodyWords >= 300 && h2Count < 2) {
      structScore -= 35;
      structDeductions.push(`Only ${h2Count} H2 heading(s) in a ${plainBodyWords}-word article (-35)`);
      addIssue({
        category: "structure",
        kind: "missing",
        severity: "medium",
        explanation: "A long article without at least two section headings is hard for answer engines to segment.",
        suggestedImprovement: "Split the article into descriptive H2 sections, one per sub-topic or question.",
      });
    }
    if (genericCount > 0) {
      const d = Math.round(30 * genericRatio);
      structScore -= d;
      structDeductions.push(`${genericCount} generic heading(s) (-${d})`);
      addIssue({
        category: "structure",
        kind: "quality",
        severity: "low",
        explanation: "Generic headings (e.g. 'Overview', 'Summary') do not describe the section's content.",
        location: contentHeadings.find((s) => GENERIC_HEADING.test(s.heading.trim()))?.heading ?? "",
        suggestedImprovement: "Rename generic headings to say what the section answers or explains.",
      });
    }
    let skipped = 0;
    for (let i = 1; i < sections.length; i++) {
      const prev = sections[i - 1] as Section;
      const cur = sections[i] as Section;
      if (cur.level - prev.level > 1) skipped++;
    }
    if (skipped > 0) {
      const d = Math.min(20, skipped * 10);
      structScore -= d;
      structDeductions.push(`${skipped} skipped heading level(s) (-${d})`);
      addIssue({
        category: "structure",
        kind: "quality",
        severity: "low",
        explanation: "Heading levels skip (for example H2 to H4), which weakens the document outline.",
        suggestedImprovement: "Use consecutive heading levels.",
      });
    }
    const longSections = sections.filter((s) => wordCount(stripInline(s.body)) > 400);
    if (longSections.length > 0) {
      const d = Math.min(20, longSections.length * 10);
      structScore -= d;
      structDeductions.push(`${longSections.length} section(s) over 400 words without sub-headings (-${d})`);
      addIssue({
        category: "structure",
        kind: "quality",
        severity: "low",
        explanation: "Very long unbroken sections are hard to extract concise answers from.",
        location: (longSections[0] as Section).heading,
        suggestedImprovement: "Break the section into sub-sections with descriptive headings.",
      });
    }
    const seenHeadings = new Set<string>();
    let dupHeadings = 0;
    for (const s of contentHeadings) {
      const k = s.heading.toLowerCase().trim();
      if (seenHeadings.has(k)) dupHeadings++;
      seenHeadings.add(k);
    }
    if (dupHeadings > 0) {
      structScore -= 10;
      structDeductions.push(`${dupHeadings} duplicate heading(s) (-10)`);
      addIssue({
        category: "structure",
        kind: "quality",
        severity: "low",
        explanation: "Duplicate headings make sections ambiguous.",
        suggestedImprovement: "Give each section a unique heading.",
      });
    }
    const descriptiveRatio = contentHeadings.length ? Math.round((1 - genericRatio) * 100) / 100 : 0;

    // ── Question coverage (never fabricate intent) ──────────────────────────
    const articleText = stripInline(body);
    let questionSource: "outline_faq" | "question_headings" | "none" = "none";
    const expected: string[] = [];
    const outlineQuestions = [
      ...(input.outline?.faq ?? []).map((f) => f.question),
      ...(input.outline?.sections ?? []).map((s) => s.heading).filter((h) => h.trim().endsWith("?")),
    ].filter((q) => typeof q === "string" && q.trim());
    if (input.brief?.objective && input.brief.objective.trim().endsWith("?")) {
      outlineQuestions.push(input.brief.objective.trim());
    }
    const covered: string[] = [];
    const uncovered: string[] = [];
    let qcScore: number | null = null;
    const qcDeductions: string[] = [];
    let qcNote: string;
    if (outlineQuestions.length > 0) {
      questionSource = "outline_faq";
      for (const q of Array.from(new Set(outlineQuestions)).slice(0, 15)) {
        expected.push(q);
        const headingHit = sections.some((s) => overlap(q, s.heading) >= 0.6);
        const bodyHit = body
          .split(/\n\s*\n/)
          .some((p) => overlap(q, stripInline(p)) >= 0.75);
        (headingHit || bodyHit ? covered : uncovered).push(clip(q, 200));
      }
      qcScore = Math.round((100 * covered.length) / expected.length);
      if (uncovered.length > 0) qcDeductions.push(`${uncovered.length} of ${expected.length} requested question(s) not addressed`);
      qcNote = "Expected questions come only from the approved outline/brief; none were invented.";
      for (const q of uncovered.slice(0, 5)) {
        addIssue({
          category: "questions",
          kind: "missing",
          severity: "medium",
          explanation: "A question requested by the approved outline/brief is not addressed in the article.",
          excerpt: clip(q, 200),
          suggestedImprovement: "Add a section or paragraph that answers this question directly.",
        });
      }
    } else {
      const qHeadings = contentHeadings.filter((s) => s.heading.trim().endsWith("?") || QUESTION_START.test(s.heading.trim()));
      if (qHeadings.length > 0) {
        questionSource = "question_headings";
        for (const s of qHeadings.slice(0, 15)) {
          expected.push(s.heading);
          (wordCount(stripInline(s.body)) >= 12 ? covered : uncovered).push(clip(s.heading, 200));
        }
        qcScore = Math.round((100 * covered.length) / expected.length);
        if (uncovered.length > 0) qcDeductions.push(`${uncovered.length} question heading(s) lack an answer of at least 12 words`);
        qcNote = "Question headings are written by the article itself; this checks they are actually answered.";
        for (const q of uncovered.slice(0, 5)) {
          addIssue({
            category: "questions",
            kind: "quality",
            severity: "medium",
            explanation: "A question heading is followed by little or no answer text.",
            location: q,
            suggestedImprovement: "Answer the question in the first sentences under the heading.",
          });
        }
      } else {
        qcNote = "No questions were requested by the outline/brief and none were written; dimension not assessed.";
      }
    }
    if (input.researchReport) {
      qcNote = clip(qcNote + " Research findings are not treated as requested questions.", 240);
    }

    // ── Entity clarity ──────────────────────────────────────────────────────
    const entityDeductions: string[] = [];
    let entityScore = 100;
    const acronymCounts = new Map<string, number>();
    for (const m of articleText.matchAll(/\b[A-Z][A-Z0-9]{1,5}\b/g)) {
      const a = m[0];
      if (/^\d+$/.test(a) || COMMON_ACRONYMS.has(a)) continue;
      acronymCounts.set(a, (acronymCounts.get(a) ?? 0) + 1);
    }
    const unexplained: string[] = [];
    for (const [a, count] of acronymCounts) {
      const defined =
        new RegExp(`\\(\\s*${a}s?\\s*\\)`).test(articleText) ||
        new RegExp(`\\b${a}s?\\s*\\(`).test(articleText) ||
        new RegExp(`\\b${a}s?\\s+(is|are|means|refers to|stands for|is short for|là viết tắt)\\b`, "i").test(articleText);
      if (!defined) {
        unexplained.push(a);
        addIssue({
          category: "entity",
          kind: "missing",
          severity: count > 1 ? "medium" : "low",
          explanation: `The acronym "${a}" is used without being expanded or defined.`,
          excerpt: a,
          suggestedImprovement: `Spell out "${a}" on first use and add a one-line definition.`,
        });
      }
    }
    if (unexplained.length > 0) {
      const d = Math.min(36, unexplained.length * 12);
      entityScore -= d;
      entityDeductions.push(`${unexplained.length} undefined acronym(s): ${unexplained.slice(0, 5).join(", ")} (-${d})`);
    }
    let ambiguous = 0;
    for (const s of sections) {
      const first = stripInline(s.body).split(/(?<=[.!?])\s+/)[0] ?? "";
      if (/^(it|they|these|those|this|that)\s+(is|are|was|were|means|allows|will|can|has|have|helps|does|do|makes)\b/i.test(first)) {
        ambiguous++;
        addIssue({
          category: "entity",
          kind: "quality",
          severity: "low",
          explanation: "The section opens with a pronoun that has no referent inside the section.",
          location: s.heading,
          excerpt: clip(first, 160),
          suggestedImprovement: "Replace the opening pronoun with the named entity or concept.",
        });
      }
    }
    if (ambiguous > 0) {
      const d = Math.min(30, ambiguous * 10);
      entityScore -= d;
      entityDeductions.push(`${ambiguous} section(s) open with an ambiguous pronoun (-${d})`);
    }
    const forms = new Map<string, Map<string, number>>();
    for (const m of articleText.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*\b/g)) {
      const w = m[0];
      if (w.length < 4 || !/[A-Z]/.test(w) || w === w.toUpperCase()) continue;
      const key = w.toLowerCase().replace(/[^a-z0-9]/g, "");
      const g = forms.get(key) ?? new Map<string, number>();
      g.set(w, (g.get(w) ?? 0) + 1);
      forms.set(key, g);
    }
    const inconsistent: string[] = [];
    for (const g of forms.values()) {
      if (g.size < 2) continue;
      const styled = Array.from(g.keys()).some((f) => /[A-Z]/.test(f.slice(1)) || f.includes("."));
      if (styled) inconsistent.push(clip(Array.from(g.keys()).join(" / "), 120));
    }
    for (const names of inconsistent.slice(0, 5)) {
      addIssue({
        category: "entity",
        kind: "quality",
        severity: "medium",
        explanation: "The same product or organization appears with inconsistent spelling.",
        excerpt: names,
        suggestedImprovement: "Use one canonical spelling throughout the article.",
      });
    }
    if (inconsistent.length > 0) {
      const d = Math.min(30, inconsistent.length * 15);
      entityScore -= d;
      entityDeductions.push(`${inconsistent.length} inconsistent name group(s) (-${d})`);
    }
    let comparisons = 0;
    for (const sentence of articleText.split(/(?<=[.!?])\s+/)) {
      const isComparison =
        /\b(better|faster|slower|cheaper|safer|more \w+|less \w+) than\b|\bvs\.?\b|\bversus\b|\bcompared (to|with)\b/i.test(sentence);
      const hasBasis = /\d|because|due to|since|based on|according to|benchmark|measured|as shown|\[src_\d+\]/i.test(sentence);
      if (isComparison && !hasBasis) {
        comparisons++;
        if (comparisons <= 3) {
          addIssue({
            category: "entity",
            kind: "missing",
            severity: "low",
            explanation: "A comparison is made without stating its basis (metric, condition, or source).",
            excerpt: clip(sentence, 200),
            suggestedImprovement: "State what the comparison is measured on, with a figure or a cited source.",
          });
        }
      }
    }
    if (comparisons > 0) {
      const d = Math.min(24, comparisons * 8);
      entityScore -= d;
      entityDeductions.push(`${comparisons} comparison(s) without stated basis (-${d})`);
    }

    // ── Citation readiness ──────────────────────────────────────────────────
    const markers =
      (input.markdown.match(/\[src_\d+\]/g)?.length ?? 0) + (input.markdown.match(/\]\(https?:\/\/[^)\s]+\)/g)?.length ?? 0);
    const fc = input.factCheckReport;
    const rr = input.researchReport;
    const counts = fc?.counts;
    const evidenceContext: "full" | "research_only" | "none" =
      fc && counts && counts.total > 0 ? "full" : rr ? "research_only" : "none";
    let citeScore: number | null = null;
    const citeDeductions: string[] = [];
    let citeNote: string;
    if (evidenceContext === "full" && fc && counts) {
      citeScore = Math.round((100 * counts.supported) / counts.total);
      citeNote =
        "Derived from FactCheckReport classifications, copied verbatim; AEO does not judge factual truth or override them.";
      const flagged = fc.claims
        .filter((c) => c.classification !== "supported")
        .sort((a, b) => rank(b.classification) - rank(a.classification))
        .slice(0, 15);
      for (const c of flagged) {
        const sev = c.classification === "contradicted" ? "critical" : c.classification === "conflicting" ? "high" : c.classification === "insufficient_evidence" ? "medium" : "low";
        const absent = c.classification === "insufficient_evidence" || c.classification === "not_verifiable";
        const explanation =
          c.classification === "contradicted"
            ? "FactCheckReport classified this claim as contradicted by retrieved sources (AEO does not independently judge truth)."
            : c.classification === "conflicting"
              ? "FactCheckReport found conflicting evidence for this claim; keep the disagreement visible."
              : c.classification === "insufficient_evidence"
                ? "No retrieved source currently backs this claim; this is absent evidence, not a finding that it is wrong."
                : "FactCheckReport marked this claim as not objectively verifiable.";
        addIssue({
          category: "citation",
          kind: absent ? "missing" : "quality",
          severity: sev,
          explanation,
          ...(c.sectionHeading ? { location: clip(c.sectionHeading, 200) } : {}),
          excerpt: clip(c.claimText, 240),
          suggestedImprovement: clip(
            c.revisionSuggestion ?? "Resolve in editorial review using the FactCheckReport recommendation.",
            400
          ),
          relatedClaimId: c.claimId,
        });
      }
      const nonSupported = counts.total - counts.supported;
      if (nonSupported > 0) citeDeductions.push(`${nonSupported} of ${counts.total} claim(s) not classified supported by FactCheckReport`);
    } else if (evidenceContext === "research_only" && rr) {
      const usable = rr.sources.filter((s) => hasUsableEvidenceContent(s)).length;
      const findings = rr.findings.length;
      const supportedRatio = findings ? rr.findings.filter((f) => f.classification === "supported").length / findings : 0;
      citeScore = Math.round((markers > 0 ? 60 : 20) + 40 * supportedRatio);
      citeNote =
        "Limited evidence context: ResearchReport only, no FactCheckReport; claim-level verification is unavailable.";
      if (markers === 0) {
        citeDeductions.push("No visible citation markers in the article (-40 vs. cited baseline)");
        addIssue({
          category: "citation",
          kind: "missing",
          severity: usable > 0 ? "medium" : "low",
          explanation:
            usable > 0
              ? `The article shows no visible citations although ${usable} retrieved source(s) are available.`
              : "The article shows no visible citations and no usable retrieved sources are available.",
          suggestedImprovement: "Cite only sources present in the ResearchReport; do not add unsourced references.",
        });
      }
      if (supportedRatio < 1) citeDeductions.push(`${Math.round((1 - supportedRatio) * 100)}% of research findings are not 'supported'`);
    } else {
      citeNote = "No ResearchReport or FactCheckReport supplied; citation readiness not assessed (limited evidence context).";
    }

    // ── FAQ usefulness (never required unless the outline asked) ────────────
    const { hasFaqSection, pairs } = extractFaqPairs(sections);
    const requestedFaq = (input.outline?.faq ?? []).length;
    let faqScore: number | null = null;
    const faqDeductions: string[] = [];
    let faqNote: string | undefined;
    if (!hasFaqSection && requestedFaq === 0) {
      faqNote = "No FAQ requested and none written; not assessed (FAQ is never required).";
    } else if (!hasFaqSection) {
      faqScore = 0;
      faqDeductions.push(`Outline requested ${requestedFaq} FAQ item(s) but the article has no FAQ section (-100)`);
      addIssue({
        category: "faq",
        kind: "missing",
        severity: "high",
        explanation: "The approved outline requested FAQ items but the article has no FAQ section.",
        suggestedImprovement: "Add the requested FAQ questions with concise answers.",
      });
    } else if (pairs.length === 0) {
      faqScore = 20;
      faqDeductions.push("FAQ section has no recognizable question/answer pairs (-80)");
      addIssue({
        category: "faq",
        kind: "quality",
        severity: "medium",
        explanation: "The FAQ section exists but no question/answer pairs could be identified.",
        suggestedImprovement: "Format each FAQ as a question heading followed by its answer.",
      });
    } else {
      const useful = pairs.filter((p) => {
        const w = wordCount(p.answer);
        return w >= 15 && w <= 150;
      }).length;
      const seenQ = new Set<string>();
      let dup = 0;
      for (const p of pairs) {
        const k = p.question.toLowerCase().replace(/\W+/g, " ").trim();
        if (seenQ.has(k)) dup++;
        seenQ.add(k);
      }
      faqScore = Math.max(0, Math.round((100 * useful) / pairs.length) - dup * 10);
      if (useful < pairs.length) faqDeductions.push(`${pairs.length - useful} of ${pairs.length} FAQ answer(s) outside 15-150 words`);
      if (dup > 0) faqDeductions.push(`${dup} duplicate FAQ question(s) (-${dup * 10})`);
      for (const p of pairs.filter((x) => wordCount(x.answer) < 15 || wordCount(x.answer) > 150).slice(0, 3)) {
        addIssue({
          category: "faq",
          kind: "quality",
          severity: "low",
          explanation: "A FAQ answer is too short or too long to be a useful standalone answer.",
          excerpt: clip(p.question, 200),
          suggestedImprovement: "Rewrite the answer to roughly 15-150 words.",
        });
      }
    }
    const validFaqPairs = pairs.filter((p) => wordCount(p.answer) >= 15).length;

    // ── Metadata readiness ─────────────────────────────────────────────────
    const title = (input.title ?? "").trim();
    const desc = (input.metadata?.description ?? "").trim();
    const kw = input.metadata?.keywords ?? [];
    let metaScore = 0;
    const metaDeductions: string[] = [];
    if (title) metaScore += 25;
    else {
      metaDeductions.push("Title missing (-25)");
      addIssue({ category: "metadata", kind: "missing", severity: "high", explanation: "The article has no title.", suggestedImprovement: "Add a descriptive title." });
    }
    if (title && title.length >= 20 && title.length <= 70) metaScore += 20;
    else if (title) {
      metaDeductions.push(`Title is ${title.length} chars, outside 20-70 (-20)`);
      addIssue({ category: "metadata", kind: "quality", severity: "low", explanation: "The title length is outside the 20-70 character range.", excerpt: clip(title, 200), suggestedImprovement: "Rewrite the title to 20-70 characters." });
    }
    if (desc) metaScore += 25;
    else {
      metaDeductions.push("Meta description missing (-25)");
      addIssue({ category: "metadata", kind: "missing", severity: "medium", explanation: "No meta description is available.", suggestedImprovement: "Write a 70-160 character description that summarizes the answer." });
    }
    if (desc && desc.length >= 70 && desc.length <= 160) metaScore += 20;
    else if (desc) {
      metaDeductions.push(`Description is ${desc.length} chars, outside 70-160 (-20)`);
      addIssue({ category: "metadata", kind: "quality", severity: "low", explanation: "The description length is outside the 70-160 character range.", excerpt: clip(desc, 200), suggestedImprovement: "Rewrite the description to 70-160 characters." });
    }
    if (kw.length > 0) metaScore += 10;
    else metaDeductions.push("No keywords supplied (-10)");
    const metaNote =
      input.metadata?.source === "derived"
        ? "Description was derived from the article body, not independently authored."
        : undefined;

    // ── Score assembly ──────────────────────────────────────────────────────
    const entry = (
      dimension: AEODimension,
      score: number | null,
      deductions: string[],
      note?: string
    ): AEOScoreEntry => {
      const weight = AEO_DIMENSION_WEIGHTS[dimension];
      const s = score === null ? null : Math.max(0, Math.min(100, score));
      return {
        dimension,
        weight,
        assessed: s !== null,
        score: s,
        points: s === null ? 0 : Math.round(((s * weight) / 100) * 100) / 100,
        rule: DIMENSION_RULE[dimension],
        deductions: deductions.slice(0, 12).map((d) => clip(d, 200)),
        ...(note ? { note: clip(note, 240) } : {}),
      };
    };
    const scoreBreakdown: AEOScoreEntry[] = [
      entry("direct_answer", directScore, directDeductions),
      entry("question_coverage", qcScore, qcDeductions, qcNote),
      entry("structure", structScore, structDeductions),
      entry("entity_clarity", entityScore, entityDeductions),
      entry("citation_readiness", citeScore, citeDeductions, citeNote),
      entry("faq_usefulness", faqScore, faqDeductions, faqNote),
      entry("metadata_readiness", metaScore, metaDeductions, metaNote),
    ];
    const assessed = scoreBreakdown.filter((e) => e.assessed);
    const weightSum = assessed.reduce((a, e) => a + e.weight, 0);
    const overallScore = weightSum === 0 ? 0 : Math.round((assessed.reduce((a, e) => a + (e.score as number) * e.weight, 0)) / weightSum);

    for (const e of scoreBreakdown) {
      if (e.assessed && (e.score as number) >= 85) strengths.push(`${DIMENSION_LABEL[e.dimension]}: no significant deductions`);
    }
    if (hasEarlyAnswer && hasConciseLead) strengths.unshift("Article opens with a concise direct answer");
    if (markers > 0) strengths.push(`${markers} visible citation marker(s) present`);

    // ── Limitations ─────────────────────────────────────────────────────────
    limitations.push("Heuristics are tuned for English and Vietnamese prose; other languages may be under-assessed.");
    if (!rr) limitations.push("No ResearchReport supplied: evidence context is limited.");
    if (!fc) limitations.push("No FactCheckReport supplied: claim-level citation readiness was not assessed.");
    for (const e of scoreBreakdown.filter((x) => !x.assessed)) {
      limitations.push(`${DIMENSION_LABEL[e.dimension]} was not assessed and is excluded from the overall score.`);
    }
    if (metaNote) limitations.push(metaNote);
    if (fc) {
      limitations.push(
        `FactCheck status "${fc.status}" is preserved unchanged; ${fc.counts.total - fc.counts.supported} claim(s) still need editorial review.`
      );
    }
    if (truncatedIssues) limitations.push(`Issue list truncated to ${MAX_AEO_ISSUES} entries.`);

    // ── Schema recommendations (recommendation only; frontend emits JSON-LD) ─
    const technical = hasCode || /tech|dev|program|code|backend|frontend|software|engineer/i.test(input.brief?.category ?? "");
    const common = [
      "Author, dates and ratings must come from real post metadata; AEO never generates them.",
      "Emit exactly one Article-type block (frontend getPostStructuredData).",
    ];
    const schemaRecommendations: AEOSchemaRecommendation[] = [
      {
        schemaType: "Article",
        recommended: !technical,
        reason: technical ? "TechArticle fits this technical content better; avoid duplicate Article blocks." : "General editorial article.",
        requirements: common,
      },
      {
        schemaType: "TechArticle",
        recommended: technical,
        reason: technical ? "Article contains code or a technical category." : "No code or technical category detected.",
        requirements: common,
      },
      {
        schemaType: "FAQPage",
        recommended: validFaqPairs >= 2,
        reason:
          validFaqPairs >= 2
            ? `${validFaqPairs} genuine visible FAQ pair(s) exist.`
            : "No genuine FAQ content; FAQ markup must not be fabricated.",
        requirements: ["Mark up only Q/A pairs that are visible on the page."],
      },
      {
        schemaType: "BreadcrumbList",
        recommended: Boolean(input.brief?.category && input.brief.category.trim()),
        reason: input.brief?.category?.trim()
          ? "A category exists; frontend builds breadcrumbs from the real page hierarchy."
          : "No category or page hierarchy available.",
        requirements: ["Breadcrumb items must mirror the actual site navigation."],
      },
    ];

    // ── Revision suggestions ────────────────────────────────────────────────
    const prio = (s: AEOIssue["severity"]): "low" | "medium" | "high" => (s === "critical" || s === "high" ? "high" : s === "medium" ? "medium" : "low");
    const order = { high: 0, medium: 1, low: 2 } as const;
    const improvement: Record<AEOIssue["category"], string> = {
      answer: "Improves extractability of the primary answer.",
      questions: "Improves coverage of the questions readers asked.",
      structure: "Improves section-level retrieval.",
      entity: "Reduces ambiguity for readers and answer engines.",
      citation: "Improves verifiability once evidence is resolved.",
      faq: "Improves standalone FAQ usefulness.",
      metadata: "Improves snippet and metadata quality.",
    };
    const revisionSuggestions: AEORevisionSuggestion[] = issues
      .map((i) => ({ i, p: prio(i.severity) }))
      .sort((a, b) => order[a.p] - order[b.p])
      .slice(0, MAX_AEO_REVISIONS)
      .map(({ i, p }, idx) => ({
        revisionId: `aeo_rev_${idx + 1}`,
        issueId: i.issueId,
        priority: p,
        affectedSection: clip(i.location || "Whole article", 200),
        suggestedChange: i.suggestedImprovement,
        expectedImprovement: improvement[i.category],
        ...(i.category === "citation"
          ? { evidenceRequirement: "Requires a retrievable source or editorial fact-check resolution; do not add unsourced citations." }
          : {}),
      }));

    return validateAEOReport({
      schemaVersion: AEO_REPORT_SCHEMA_VERSION,
      aeoId: input.aeoId,
      generatedAt: input.generatedAt ?? new Date().toISOString(),
      overallScore,
      scoreBreakdown,
      strengths: strengths.slice(0, 15),
      issues,
      questionCoverage: {
        questionSource,
        expectedCount: expected.length,
        coveredCount: covered.length,
        covered: covered.slice(0, 15),
        uncovered: uncovered.slice(0, 15),
        note: clip(qcNote, 240),
      },
      entityClarity: {
        unexplainedAcronyms: unexplained.slice(0, 15),
        ambiguousReferenceCount: ambiguous,
        inconsistentNames: inconsistent.slice(0, 10),
        comparisonsMissingBasis: comparisons,
      },
      answerReadiness: {
        hasEarlyAnswer,
        leadWordCount: leadWords,
        hasConciseLead,
        headingCount: contentHeadings.length,
        descriptiveHeadingRatio: descriptiveRatio,
      },
      citationReadiness: {
        evidenceContext,
        supportedClaims: counts?.supported ?? 0,
        insufficientEvidenceClaims: counts?.insufficient_evidence ?? 0,
        notVerifiableClaims: counts?.not_verifiable ?? 0,
        conflictingClaims: counts?.conflicting ?? 0,
        contradictedClaims: counts?.contradicted ?? 0,
        visibleCitationMarkers: markers,
        note: clip(citeNote, 300),
      },
      schemaRecommendations,
      revisionSuggestions,
      limitations: limitations.slice(0, 15),
      disclaimer: AEO_SCORE_DISCLAIMER,
    });
  }
}

function rank(c: string): number {
  return c === "contradicted" ? 4 : c === "conflicting" ? 3 : c === "insufficient_evidence" ? 2 : 1;
}

export const aeoAnalyzerService = new AEOAnalyzerService();
