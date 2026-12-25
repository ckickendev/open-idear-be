// =============================================================================
//  CHUNKED FORMATTING-SAFE TRANSLATION TEST SUITE
//  tests/chunkedTranslation.test.ts
//
//  Run with:
//    node -r ts-node/register tests/chunkedTranslation.test.ts
// =============================================================================

import assert from "node:assert";
import test from "node:test";
import {
  ArticleTranslationWorkflow,
  freezeProtectedBlocks,
  restoreProtectedBlocks,
  splitIntoTranslationChunks,
} from "../ai/workflow/translation.workflow";
import type { TranslatorAgent, TranslatorInput } from "../ai/agent/translator.agent";
import type { AgentOptions } from "../ai/agent/types";

test("translationChunker — freezes and restores protected blocks safely", () => {
  const source = [
    "## Introduction",
    "Read the [official guide](https://example.com/docs/a?b=1&c=2) and check `const x = $1`.",
    "",
    "```ts",
    "const price = '$100'; // $& should stay intact",
    "export function run() { return price; }",
    "```",
    "",
    '<div data-type="product-card" data-product-id="prod-123" data-layout="card"></div>',
    '<img src="https://cdn.example.com/a.webp" alt="diagram" data-media-id="m1" data-attribution-url="https://unsplash.com/x" data-provider="unsplash" />',
    '<pre><code class="language-mermaid">graph TD\nA--&gt;B</code></pre>',
  ].join("\n");

  const frozen = freezeProtectedBlocks(source);
  assert.ok(frozen.tokens.size >= 6, `Expected >= 6 frozen tokens, got ${frozen.tokens.size}`);
  assert.ok(!frozen.text.includes("const price = '$100'"));
  assert.ok(!frozen.text.includes("prod-123"));
  assert.ok(!frozen.text.includes("https://example.com/docs/a?b=1&c=2"));
  assert.ok(frozen.text.includes("[official guide]("), "Anchor text must remain translatable");

  // Simulate model translating prose & anchor text and injecting accidental whitespace in a token
  const simulated = frozen.text
    .replace("## Introduction", "## Giới thiệu")
    .replace("[official guide]", "[hướng dẫn chính thức]")
    .replace("[[OI_KEEP_0]]", "[[ OI_KEEP_0 ]]");

  const { restored, missingTokens } = restoreProtectedBlocks(simulated, frozen.tokens);
  assert.deepStrictEqual(missingTokens, []);
  assert.ok(restored.includes("[hướng dẫn chính thức](https://example.com/docs/a?b=1&c=2)"));
  assert.ok(restored.includes("const price = '$100'; // $& should stay intact"));
  assert.ok(restored.includes('data-product-id="prod-123"'));
  assert.ok(restored.includes('data-attribution-url="https://unsplash.com/x"'));
  assert.ok(restored.includes("`const x = $1`"));
});

test("translationChunker — translates image captions and alt text, nothing else in the tag", () => {
  const image =
    '<img src="https://cdn.example.com/a.webp" alt="Server rack" data-media-id="m1" data-caption="The `cache` layer &amp; a &quot;hot&quot; node" data-provider="unsplash">';
  const frozen = freezeProtectedBlocks(`<p>Intro</p>${image}<p>End</p>`);
  assert.ok(!frozen.text.includes("cdn.example.com"), "Image URL must stay hidden from the model");
  assert.ok(frozen.text.includes("The `cache` layer"), "Caption must be sent for translation");

  const translated = frozen.text
    .replace("Server rack", "Tủ máy chủ")
    .replace(/The `cache` layer.*?node/, 'Lớp <b>`cache`</b> & nút "nóng"');
  const { restored, missingTokens } = restoreProtectedBlocks(translated, frozen.tokens);
  assert.deepStrictEqual(missingTokens, []);
  assert.strictEqual(
    restored,
    '<p>Intro</p><img src="https://cdn.example.com/a.webp" alt="Tủ máy chủ" data-media-id="m1" data-caption="Lớp `cache` &amp; nút &quot;nóng&quot;" data-provider="unsplash"><p>End</p>',
  );

  // The model dropped the captions: the image keeps its original text
  const dropped = frozen.text.replace(/<figcaption[\s\S]*<\/figcaption>/, "");
  assert.strictEqual(
    restoreProtectedBlocks(dropped, frozen.tokens).restored,
    `<p>Intro</p>${image}<p>End</p>`,
  );

  // No caption and an empty alt: nothing extra is sent
  assert.strictEqual(freezeProtectedBlocks('<img src="/a.png" alt="">').text, "[[OI_KEEP_0]]");
});

test("translationChunker — splits along H2 boundaries and merges small sections", () => {
  const md = [
    "Intro paragraph.",
    "",
    "## Section One",
    "A".repeat(80),
    "",
    "## Section Two",
    "B".repeat(80),
    "",
    "## Section Three",
    "C".repeat(80),
  ].join("\n");

  const single = splitIntoTranslationChunks(md, false, 1000);
  assert.strictEqual(single.length, 1);

  const chunks = splitIntoTranslationChunks(md, false, 150);
  assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);
  assert.ok(chunks[0].includes("Intro paragraph."));
  assert.ok(chunks.some((c) => c.startsWith("## Section Two")));
  assert.ok(chunks.some((c) => c.startsWith("## Section Three")));
});

test("ArticleTranslationWorkflow — single-chunk fast path", async () => {
  let calls = 0;
  const mockAgent = {
    execute: async (input: TranslatorInput) => {
      calls++;
      return {
        success: true,
        data: {
          title: "Tiêu đề đã dịch",
          description: "Mô tả đã dịch",
          slug: "tieu-de-da-dich",
          content: input.sourceContent.replace("Hello", "Xin chào"),
          seo: { metaTitle: "Tiêu đề đã dịch" },
        },
        executionTimeMs: 10,
        estimatedCost: 0,
        promptName: "translator",
      };
    },
  } as unknown as TranslatorAgent;

  const wf = new ArticleTranslationWorkflow(mockAgent, { maxChunkChars: 5000 });
  const res = await wf.execute({
    sourceLocale: "en",
    targetLocale: "vi",
    sourceTitle: "Hello Title",
    sourceContent: "Hello world with `keepMe()`.",
  });

  assert.strictEqual(calls, 1);
  assert.strictEqual(res.chunkCount, 1);
  assert.strictEqual(res.protectedBlockCount, 1);
  assert.strictEqual(res.content, "Xin chào world with `keepMe()`.");
  assert.strictEqual(res.title, "Tiêu đề đã dịch");
});

test("ArticleTranslationWorkflow — multi-chunk preserves order, metadata, concurrency & retries dropped token", async () => {
  const seenInputs: TranslatorInput[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let droppedOnce = false;

  const mockAgent = {
    execute: async (input: TranslatorInput) => {
      seenInputs.push(input);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;

      let content = `[VI] ${input.sourceContent}`;
      // Drop the token once on the first non-zero chunk that contains OI_KEEP_0
      if (!droppedOnce && input.sourceContent.includes("[[OI_KEEP_0]]") && seenInputs.length > 1) {
        droppedOnce = true;
        content = content.replace("[[OI_KEEP_0]]", "");
      }

      return {
        success: true,
        data: {
          title: seenInputs.length === 1 ? "Tiêu đề chính" : "Ignored title",
          description: seenInputs.length === 1 ? "Mô tả chính" : "Ignored desc",
          slug: seenInputs.length === 1 ? "tieu-de-chinh" : "ignored-slug",
          content,
        },
        executionTimeMs: 15,
        estimatedCost: 0,
        promptName: "translator",
      };
    },
  } as unknown as TranslatorAgent;

  const longDoc = [
    "## Part One",
    "Opening text for the article. ".repeat(5),
    "",
    "## Part Two",
    "Middle text with `importantFn()`. ".repeat(4),
    "",
    "## Part Three",
    "Closing text for the article. ".repeat(5),
  ].join("\n");

  const wf = new ArticleTranslationWorkflow(mockAgent, { maxChunkChars: 180, concurrency: 2 });
  const res = await wf.execute({
    sourceLocale: "en",
    targetLocale: "vi",
    sourceTitle: "Main Title",
    sourceContent: longDoc,
  });

  assert.strictEqual(res.title, "Tiêu đề chính");
  assert.strictEqual(res.slug, "tieu-de-chinh");
  assert.ok(res.chunkCount >= 3);
  assert.ok(maxInFlight <= 2, `Concurrency exceeded limit: ${maxInFlight}`);
  assert.strictEqual(droppedOnce, true, "Should have triggered the single-retry path");
  assert.ok(res.content.includes("`importantFn()`"), "Dropped token must be recovered on retry");
  assert.strictEqual(res.missingProtectedTokens, undefined);
  assert.ok(res.content.indexOf("Part One") < res.content.indexOf("Part Two"));
  assert.ok(res.content.indexOf("Part Two") < res.content.indexOf("Part Three"));
});

test("ArticleTranslationWorkflow — respects AbortSignal cancellation", async () => {
  const controller = new AbortController();
  const mockAgent = {
    execute: async (_input: TranslatorInput, options?: AgentOptions) => {
      controller.abort();
      if (options?.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      return {
        success: true,
        data: { title: "T", description: "D", slug: "t", content: "C" },
        executionTimeMs: 1,
        estimatedCost: 0,
        promptName: "translator",
      };
    },
  } as unknown as TranslatorAgent;

  const wf = new ArticleTranslationWorkflow(mockAgent, { maxChunkChars: 40, concurrency: 1 });
  await assert.rejects(
    () =>
      wf.execute(
        {
          sourceLocale: "en",
          targetLocale: "vi",
          sourceTitle: "T",
          sourceContent: "## A\n" + "x".repeat(50) + "\n\n## B\n" + "y".repeat(50),
        },
        { signal: controller.signal },
      ),
    (err: Error) => err.name === "AbortError",
  );
});
