// =============================================================================
//  TRANSLATION CHUNKER & FORMATTING PROTECTOR
//  ai/workflow/translationChunker.ts
//
//  Pure, zero-dependency helpers that:
//  1. Freeze delicate blocks (fenced code, HTML <pre>/<code>, TipTap custom
//     NodeViews, <img> tags, and Markdown link/image URLs) behind deterministic
//     placeholder tokens (`[[OI_KEEP_0]]`) before sending content to the LLM.
//  2. Split long articles along semantic H2 (or paragraph) boundaries without
//     ever splitting inside a placeholder token.
//  3. Restore all tokens using a function replacer (immune to `$&` / `$1`
//     special replacement patterns) and report any tokens dropped by the model.
// =============================================================================

export interface FrozenContent {
  readonly text: string;
  readonly tokens: ReadonlyMap<string, string>;
  readonly isHtml: boolean;
}

export interface RestoreResult {
  readonly restored: string;
  readonly missingTokens: string[];
}

export const DEFAULT_MAX_CHUNK_CHARS = 6000;
export const DEFAULT_TRANSLATION_CONCURRENCY = 3;

const HTML_DETECT_REGEX = /<(?:p|h[1-6]|div|pre|ul|ol|table|blockquote|img)\b[^>]*>/i;

const TOKEN_PREFIX = "OI_KEEP_";

function makeToken(index: number): string {
  return `[[${TOKEN_PREFIX}${index}]]`;
}

/**
 * Replaces code blocks, TipTap custom NodeViews, <img> tags, inline code, and
 * Markdown link/image URLs with atomic `[[OI_KEEP_N]]` placeholder tokens so
 * the LLM cannot alter, translate, or corrupt them.
 */
export function freezeProtectedBlocks(rawContent: string): FrozenContent {
  if (!rawContent) {
    return { text: "", tokens: new Map(), isHtml: false };
  }

  const normalized = rawContent.replace(/\r\n/g, "\n");
  const isHtml = HTML_DETECT_REGEX.test(normalized);
  const tokens = new Map<string, string>();
  let nextIndex = 0;

  const store = (original: string): string => {
    const token = makeToken(nextIndex++);
    tokens.set(token, original);
    return token;
  };

  let text = normalized;

  // 1. Fenced Markdown code blocks (``` or ~~~)
  text = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (match) => store(match));

  // 2. HTML <pre>...</pre> blocks (e.g. TipTap code blocks & Mermaid diagrams)
  text = text.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, (match) => store(match));

  // 3. Custom TipTap NodeViews (image-placeholder, product-card, product-embed)
  text = text.replace(
    /<div\b[^>]*data-type=["'](?:image-placeholder|product-card|product-embed)["'][^>]*>[\s\S]*?<\/div>/gi,
    (match) => store(match),
  );

  // 4. HTML <img> tags (preserves src, data-media-id, data-attribution-url, data-provider, data-caption)
  text = text.replace(/<img\b[^>]*\/?>/gi, (match) => store(match));

  // 5. HTML inline <code>...</code> tags
  text = text.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, (match) => store(match));

  // 6. Markdown inline code spans (`...`)
  text = text.replace(/`[^`\n]+`/g, (match) => store(match));

  // 7. Markdown image/link URLs inside `](url)` — keeps URLs exact while allowing alt/anchor translation
  text = text.replace(
    /\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g,
    (_match, url: string) => `](${store(url)})`,
  );

  return { text, tokens, isHtml };
}

/**
 * Restores all `[[OI_KEEP_N]]` tokens back to their exact original strings.
 * Tolerates accidental whitespace injected inside brackets (e.g. `[[ OI_KEEP_0 ]]`)
 * and returns any tokens that are missing from the translated output.
 */
export function restoreProtectedBlocks(
  translatedText: string,
  tokens: ReadonlyMap<string, string>,
): RestoreResult {
  if (!translatedText || tokens.size === 0) {
    return { restored: translatedText || "", missingTokens: [] };
  }

  let restored = translatedText;
  const missingTokens: string[] = [];

  // Build index lookup from numeric ID -> original string
  const byId = new Map<string, { token: string; original: string }>();
  const foundIds = new Set<string>();

  for (const [token, original] of tokens.entries()) {
    const idMatch = token.match(/(\d+)/);
    if (idMatch) {
      byId.set(idMatch[1], { token, original });
    }
  }

  // Up to 2 passes in case a frozen token was nested inside another block
  const tokenRegex = /\[\[\s*OI_KEEP_(\d+)\s*\]\]/g;
  for (let pass = 0; pass < 2; pass++) {
    const before = restored;
    restored = restored.replace(tokenRegex, (fullMatch, id: string) => {
      const entry = byId.get(id);
      if (!entry) return fullMatch;
      foundIds.add(id);
      return entry.original;
    });
    if (restored === before) break;
  }

  for (const [id, entry] of byId.entries()) {
    if (!foundIds.has(id)) {
      missingTokens.push(entry.token);
    }
  }

  return { restored, missingTokens };
}

/**
 * Extracts only the subset of `tokens` that appear inside a given chunk string.
 */
export function getTokensInChunk(
  chunk: string,
  allTokens: ReadonlyMap<string, string>,
): Map<string, string> {
  const subset = new Map<string, string>();
  const matches = chunk.match(/\[\[OI_KEEP_\d+\]\]/g);
  if (!matches) return subset;
  for (const token of matches) {
    const val = allTokens.get(token);
    if (val !== undefined) {
      subset.set(token, val);
    }
  }
  return subset;
}

/**
 * Splits an oversized single section on paragraph/block boundaries so each piece
 * stays close to `maxChars` without cutting mid-sentence or mid-token.
 */
function splitOversizedSection(
  section: string,
  maxChars: number,
  isHtml: boolean,
): string[] {
  const separator = isHtml ? "\n" : "\n\n";
  const units = isHtml
    ? section
        .split(/(?<=<\/(?:p|h[1-6]|ul|ol|blockquote|table|div)>)\s*/i)
        .filter((u) => u.trim().length > 0)
    : section.split(/\n{2,}/).filter((u) => u.trim().length > 0);

  if (units.length <= 1) {
    return [section.trim()];
  }

  const chunks: string[] = [];
  let current = "";

  for (const unit of units) {
    const candidate = current ? `${current}${separator}${unit}` : unit;
    if (candidate.length <= maxChars || !current) {
      current = candidate;
    } else {
      chunks.push(current);
      current = unit;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Splits frozen article content into translation chunks along H2 section
 * boundaries, merging adjacent short sections up to `maxChars`.
 * Returns `[text]` unchanged when the article already fits in a single chunk.
 */
export function splitIntoTranslationChunks(
  frozenText: string,
  isHtml: boolean,
  maxChars: number = DEFAULT_MAX_CHUNK_CHARS,
): string[] {
  const trimmed = frozenText.trim();
  if (!trimmed || trimmed.length <= maxChars) {
    return trimmed ? [trimmed] : [];
  }

  // Split at H2 boundaries so each chunk starts cleanly at a major section
  const rawSections = isHtml
    ? trimmed.split(/(?=<h2\b)/i).filter((s) => s.trim().length > 0)
    : trimmed.split(/(?=^##\s+)/m).filter((s) => s.trim().length > 0);

  const separator = isHtml ? "\n" : "\n\n";
  const chunks: string[] = [];
  let buffer = "";

  const flushBuffer = () => {
    if (buffer.trim()) {
      chunks.push(buffer.trim());
    }
    buffer = "";
  };

  for (const rawSection of rawSections) {
    const section = rawSection.trim();
    if (!section) continue;

    if (section.length > maxChars) {
      flushBuffer();
      chunks.push(...splitOversizedSection(section, maxChars, isHtml));
      continue;
    }

    const candidate = buffer ? `${buffer}${separator}${section}` : section;
    if (candidate.length <= maxChars) {
      buffer = candidate;
    } else {
      flushBuffer();
      buffer = section;
    }
  }

  flushBuffer();
  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Runs async tasks with a strict concurrency cap, preserving result order
 * and respecting an optional AbortSignal.
 */
export async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
  signal?: AbortSignal,
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      if (signal?.aborted) {
        const err = new Error("Translation was aborted.");
        err.name = "AbortError";
        throw err;
      }
      const current = nextIndex++;
      if (current >= tasks.length) return;
      results[current] = await tasks[current]();
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
