// =============================================================================
//  AI CONTENT STUDIO — EDITOR PASS
//  ai/content-studio/article-editor.ts
//
//  A second AI reads the finished draft, cuts filler and repetition, sharpens
//  the opening and removes experiences the author never described.
//
//  The draft always survives: code, diagrams and images are taken out before the
//  edit, every edited section is checked, and a section that fails keeps its
//  draft text. If the edit fails as a whole, the draft is returned unchanged.
// =============================================================================

import { executePlanning } from "./planning-execution";
import type { BrandVoiceProfile } from "../brand-voice";
const writingStyleService = require("../../services/writingStyle.services");

const MAX_DRAFT_LENGTH = 60_000;
const MAX_AUTHOR_INPUT_LENGTH = 4_000;
const MODEL_TIMEOUT_MS = 90_000;
const TOTAL_TIMEOUT_MS = 170_000;
/** Below this many words a section is too short for its length to say anything */
const SHORT_SECTION_WORDS = 60;
/** An edit removes filler. A section that loses more than this also lost explanations. */
const MIN_KEPT = 0.75;

export interface EditArticleInput {
  readonly markdown: string;
  readonly title: string;
  readonly language: "en" | "vi";
  readonly authorInput?: string | undefined;
  /** The opening the author picked. It is never edited. */
  readonly fixedOpening?: string | undefined;
  readonly model?: string | undefined;
  readonly userId?: string | undefined;
  readonly brandVoice?: Partial<BrandVoiceProfile> | undefined;
  readonly brandVoiceId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface EditArticleResult {
  readonly markdown: string;
  readonly applied: boolean;
  readonly sectionsEdited: number;
  readonly wordsBefore: number;
  readonly wordsAfter: number;
  /** Why the draft was kept, when `applied` is false */
  readonly reason?: "too_long" | "failed" | "unsafe" | "unchanged";
}

const HEADING_PATTERN = /^#{1,6}\s+\S/;
const KEEP_PATTERN = /\[\[KEEP_\d+\]\]/g;
const FIRST_PERSON = {
  en: /\b(?:I|I'm|I've|I'd|my|mine|we|our)\b/,
  vi: /(?<!\p{L})(?:tôi|mình|tui|tớ)(?!\p{L})/iu,
} as const;

/**
 * Boxes a reader relies on: warnings, checks and the summary of a guide. Tips and takeaways may be cut.
 * The labels are the ones the website knows (LABELS in guideBlocks.ts, frontend).
 */
const PROTECTED_CALLOUT =
  /^[ \t]*>[ \t]*(?:\*\*\s*(warning|cảnh báo|chú ý|danger|caution|nguy hiểm|cẩn thận|check|how to check|kiểm tra|cách kiểm tra|at a glance|tóm tắt|thông tin nhanh)\s*:?\s*\*\*|\[!(warning|danger|caution|check)\])/gimu;
const TASK_ITEM = /^[ \t]*(?:>[ \t]*)?[-*+][ \t]+\[[ xX]\][ \t]+\S/gm;

const countWords = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const flatten = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Swaps code blocks, diagrams and images for markers, so they cannot be changed. */
export function protectBlocks(markdown: string): { text: string; restore: (edited: string) => string } {
  const kept: string[] = [];
  const keep = (block: string): string => `[[KEEP_${kept.push(block)}]]`;
  const text = markdown
    .replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2[ \t]*$/gm, keep)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, keep);
  return {
    text,
    restore: (edited) => edited.replace(KEEP_PATTERN, (marker) => kept[Number(marker.slice(7, -2)) - 1] ?? marker),
  };
}

/** The introduction, then one part per heading. */
export function splitSections(markdown: string): string[] {
  const sections: string[] = [""];
  for (const line of markdown.split("\n")) {
    if (HEADING_PATTERN.test(line)) sections.push(line);
    else sections[sections.length - 1] += `${sections[sections.length - 1] ? "\n" : ""}${line}`;
  }
  return sections;
}

const headingOf = (section: string): string => {
  const line = section.split("\n", 1)[0] ?? "";
  return HEADING_PATTERN.test(line) ? flatten(line) : "";
};

/** Numbers that carry a fact. List markers and small counts ("3 reasons") are ignored. */
function factualNumbers(text: string): Set<string> {
  const numbers = text.replace(/^\s*\d+[.)]\s/gm, " ").match(/\d+(?:[.,]\d+)*/g) ?? [];
  return new Set(numbers.filter((n) => n.length > 1 && !/^1[0-2]$/.test(n)));
}

const matches = (text: string, pattern: RegExp): string => (text.match(pattern) ?? []).sort().join("\n");

/** The labels of the protected boxes, in order. */
const protectedCallouts = (text: string): string =>
  [...text.normalize("NFC").matchAll(PROTECTED_CALLOUT)].map((m) => (m[1] ?? m[2] ?? "").toLowerCase()).join("|");

/** Why an edited section cannot be used, or null when it is safe. */
export function findSectionProblem(
  before: string,
  after: string,
  context: { language: "en" | "vi"; knownNumbers: Set<string>; fixedOpening?: string | undefined }
): string | null {
  const wordsBefore = countWords(before);
  const wordsAfter = countWords(after);
  if (wordsBefore > 0 && wordsAfter <= countWords(headingOf(after))) return "empty";
  if (wordsBefore >= SHORT_SECTION_WORDS && wordsAfter < wordsBefore * MIN_KEPT) return "lost_content";
  if (wordsAfter > Math.max(wordsBefore * 1.35, wordsBefore + 40)) return "too_much_new_text";

  if ((before.match(KEEP_PATTERN) ?? []).join() !== (after.match(KEEP_PATTERN) ?? []).join()) return "lost_code_or_image";
  if (matches(before, /\]\([^)\s]+\)|https?:\/\/[^\s)]+|\[\d+\]/g) !== matches(after, /\]\([^)\s]+\)|https?:\/\/[^\s)]+|\[\d+\]/g)) {
    return "changed_links";
  }
  const tableRow = /^\s*\|.*\|\s*$/gm;
  if ((before.match(tableRow) ?? []).length !== (after.match(tableRow) ?? []).length) return "changed_table";
  if (protectedCallouts(before) !== protectedCallouts(after)) return "changed_callout";
  if ((after.match(TASK_ITEM) ?? []).length < (before.match(TASK_ITEM) ?? []).length) return "lost_checklist_item";

  if ([...factualNumbers(after)].some((n) => !context.knownNumbers.has(n))) return "new_number";
  if (!FIRST_PERSON[context.language].test(before) && FIRST_PERSON[context.language].test(after)) return "new_first_person";

  const opening = context.fixedOpening && flatten(context.fixedOpening);
  if (opening && flatten(before).includes(opening) && !flatten(after).includes(opening)) return "changed_opening";
  return null;
}

/** Takes each edited section that is safe and keeps the draft for the rest. Null when the structure changed. */
export function mergeEditedSections(
  draft: string,
  edited: string,
  context: Omit<Parameters<typeof findSectionProblem>[2], "knownNumbers"> & { authorInput?: string | undefined }
): { markdown: string; sectionsEdited: number; problems: string[] } | null {
  const before = splitSections(draft);
  const after = splitSections(edited);
  if (before.length !== after.length || before.some((section, i) => headingOf(section) !== headingOf(after[i]!))) return null;

  const knownNumbers = factualNumbers(`${draft}\n${context.authorInput ?? ""}`);
  const problems: string[] = [];
  let sectionsEdited = 0;
  const merged = before.map((section, i) => {
    const candidate = after[i]!;
    if (flatten(section) === flatten(candidate)) return section.trim();
    const problem = findSectionProblem(section, candidate, { ...context, knownNumbers });
    if (problem) {
      problems.push(`${headingOf(section) || "introduction"}: ${problem}`);
      return section.trim();
    }
    sectionsEdited++;
    return candidate.trim();
  });
  return { markdown: merged.filter(Boolean).join("\n\n"), sectionsEdited, problems };
}

const stripOuterFence = (text: string): string =>
  text.trim().replace(/^```(?:markdown|md)\s*\n([\s\S]*)\n```$/i, "$1").trim();

/** Edits a finished draft. Only a cancelled request throws; any other failure returns the draft. */
export async function editArticle(input: EditArticleInput): Promise<EditArticleResult> {
  const draft = input.markdown.replace(/\r\n/g, "\n").trim();
  const wordsBefore = countWords(draft);
  const keepDraft = (reason: NonNullable<EditArticleResult["reason"]>): EditArticleResult => ({
    markdown: input.markdown,
    applied: false,
    sectionsEdited: 0,
    wordsBefore,
    wordsAfter: wordsBefore,
    reason,
  });
  if (!draft) return keepDraft("unchanged");
  if (draft.length > MAX_DRAFT_LENGTH) return keepDraft("too_long");

  const authorInput = input.authorInput?.trim().slice(0, MAX_AUTHOR_INPUT_LENGTH) || undefined;
  const fixedOpening = input.fixedOpening?.trim() || undefined;
  const { text, restore } = protectBlocks(draft);
  const timeout = AbortSignal.timeout(TOTAL_TIMEOUT_MS);

  try {
    const result = await executePlanning<string>(
      {
        scope: "writer",
        promptName: "content-studio-editor",
        promptVersion: "v1",
        featureId: "content_studio_editor",
        responseFormat: "text",
        timeoutMsOverride: MODEL_TIMEOUT_MS,
        signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
        ...(input.userId !== undefined && { userId: input.userId }),
        ...(input.brandVoice !== undefined && { brandVoice: input.brandVoice }),
        ...(input.brandVoiceId !== undefined && { brandVoiceId: input.brandVoiceId }),
        input: {
          article: text,
          title: input.title,
          language: input.language === "vi" ? "Vietnamese" : "English",
          authorInput: authorInput ?? "(none given)",
          fixedOpening: fixedOpening ?? "(none)",
          writingStyle: await writingStyleService.getPromptBlock(input.userId, input.language),
        },
      },
      input.model
    );
    if (typeof result.data !== "string" || !result.data.trim()) throw result.error ?? new Error("The editor returned no text.");

    const merged = mergeEditedSections(text, stripOuterFence(result.data), {
      language: input.language,
      authorInput,
      fixedOpening,
    });
    if (!merged) {
      console.warn("[ContentStudioEditor] The edit changed the headings. Keeping the draft.");
      return keepDraft("unsafe");
    }
    if (merged.problems.length > 0) {
      console.warn(`[ContentStudioEditor] Draft text kept for ${merged.problems.length} section(s): ${merged.problems.join("; ")}`);
    }
    if (merged.sectionsEdited === 0) return keepDraft(merged.problems.length > 0 ? "unsafe" : "unchanged");

    const markdown = restore(merged.markdown);
    return { markdown, applied: true, sectionsEdited: merged.sectionsEdited, wordsBefore, wordsAfter: countWords(markdown) };
  } catch (err) {
    input.signal?.throwIfAborted();
    console.warn(`[ContentStudioEditor] Keeping the draft: ${err instanceof Error ? err.message.slice(0, 200) : "unknown error"}`);
    return keepDraft("failed");
  }
}
