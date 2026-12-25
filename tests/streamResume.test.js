require("ts-node/register");
/**
 * An article survives a provider that breaks off in the middle. Offline.
 * Run: node -r ts-node/register tests/streamResume.test.js
 */
const assert = require("assert");
require("mongoose").set("bufferCommands", false); // no database here: do not wait for one
const { ExecutionFacade } = require("../ai/execution/facade");
const { ResumableText } = require("../ai/execution/streamResume");
const { providerRegistry } = require("../ai/provider");
const { AIError } = require("../ai/provider/types");
const { GeminiProvider } = require("../ai/provider/gemini.provider");

const overloaded = () => new AIError("[503 UNAVAILABLE] high demand", "service_unavailable", true, undefined, undefined, 503);

/** Plays one script per call: strings are streamed, an error is thrown. */
function useScripts(scripts) {
  const calls = [];
  providerRegistry.register({
    id: "mock-resume",
    async generate() { throw new Error("unused"); },
    async generateJSON() { throw new Error("unused"); },
    async *stream(messages, options) {
      calls.push({ messages, model: options.model });
      for (const step of scripts[calls.length - 1] ?? []) {
        if (step instanceof Error) throw step;
        yield step;
      }
      return { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    },
  });
  return calls;
}

async function write(extra = {}) {
  let text = "";
  const stream = new ExecutionFacade().executeStream({
    scope: "writer", promptName: "writer", promptVersion: "v2", input: { plan: { title: "T" } },
    defaultModel: "fast", resumeOnBreak: true, ...extra,
  });
  try {
    for await (const chunk of stream) text += chunk;
    return { text };
  } catch (error) {
    return { text, error };
  }
}

async function main() {
  for (const id of providerRegistry.list()) providerRegistry.unregister(id);
  const whole = "## A\n\nOne.\n\n```js\na();\n\nb();\n```\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\nLast line";
  const buffer = new ResumableText();
  let released = "";
  for (const char of whole) {
    const ready = buffer.push(char);
    assert(!ready || ready.endsWith("\n"), "only finished blocks are released");
    assert.strictEqual((released += ready).split("```").length % 2, 1, "a code block is never released half");
  }
  assert.strictEqual(released + buffer.flush(), whole);
  console.log("✓ text is released in finished blocks and nothing is lost");

  let calls = useScripts([
    ["## A\n\nFirst.\n\nSecond half of a sen", overloaded()],
    ["First.\n\n", "Second sentence, complete.\n\n## B\n\nEnd."],
  ]);
  let result = await write();
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.text, "## A\n\nFirst.\n\nSecond sentence, complete.\n\n## B\n\nEnd.");
  assert.strictEqual(calls.length, 2);
  const [assistant, instruction] = calls[1].messages.slice(-2);
  assert.deepStrictEqual([assistant.role, assistant.content, instruction.role], ["assistant", "## A\n\nFirst.", "user"]);
  console.log("✓ a broken article continues after its last finished paragraph, without repeats");

  calls = useScripts([["Half a sen", overloaded()], ["A fresh start.\n\nDone."]]);
  assert.strictEqual((await write()).text, "A fresh start.\n\nDone.");
  assert.strictEqual(calls[1].messages.length, calls[0].messages.length);
  console.log("✓ with no finished paragraph yet, it starts again");

  calls = useScripts([["One.\n\nTwo", overloaded()], [overloaded()], ["Two.\n\nThree."]]);
  assert.strictEqual((await write()).text, "One.\n\nTwo.\n\nThree.");
  assert.notStrictEqual(calls[2].model, calls[0].model);
  calls = useScripts([["One.\n\nTw", overloaded()], ["Two.\n\nThr", overloaded()], ["Three."]]);
  assert.strictEqual((await write()).text, "One.\n\nTwo.\n\nThree.");
  assert.strictEqual(calls[1].model, calls[0].model);
  assert.notStrictEqual(calls[2].model, calls[0].model);
  console.log("✓ when the model stays overloaded, another model finishes the article");

  calls = useScripts(Array.from({ length: 20 }, () => ["One.\n\nTwo", overloaded()]));
  result = await write();
  assert.match(result.error.message, /high demand/);
  assert(calls.length <= 5, `bounded, was ${calls.length}`);
  for (const error of [
    new AIError("bad key", "auth_error", false, undefined, undefined, 401),
    new AIError("daily quota", "quota_exceeded", false, undefined, undefined, 429),
  ]) {
    calls = useScripts([["One.\n\nTwo", error], ["Never."]]);
    result = await write();
    assert.strictEqual(result.error.code, error.code);
    assert.strictEqual(calls.length, 1);
  }
  calls = useScripts([["One.\n\nTwo", overloaded()], ["Never."]]);
  assert((await write({ resumeOnBreak: undefined })).error);
  assert.strictEqual(calls.length, 1);
  console.log("✓ tries are limited, and quota, key and opt-out cases stop at once");

  const controller = new AbortController();
  calls = useScripts([["One.\n\nTwo", overloaded()], ["Never."]]);
  setTimeout(() => controller.abort(), 200);
  assert((await write({ signal: controller.signal })).error);
  assert.strictEqual(calls.length, 1);
  console.log("✓ a cancelled article is not continued");

  // What Gemini really sends: the error as an event, then the same error without the event prefix
  const gemini = new GeminiProvider("test-key");
  const originalFetch = globalThis.fetch;
  const failure = { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } };
  const event = (text, finishReason) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }], role: "model" }, finishReason }] })}\r\n\r\n`;
  const readAll = async (body) => {
    globalThis.fetch = async () => new Response(body, { status: 200 });
    let text = "";
    try {
      for await (const chunk of gemini.stream([{ role: "user", content: "Hi" }], { model: "gemini-3.5-flash-lite" })) text += chunk;
      return { text };
    } catch (error) {
      return { text, error };
    }
  };
  try {
    const broken = await readAll(`${event("Hello")}data: ${JSON.stringify(failure)}\r\n\r\n${JSON.stringify(failure, null, 2)}\n`);
    assert.deepStrictEqual([broken.text, broken.error.code, broken.error.retryable], ["Hello", "service_unavailable", true]);
    // Together the SDK loses the error event; apart it is passed on
    assert.match(broken.error.message, /overloaded/);
    const parts = [event("Hello"), `data: ${JSON.stringify(failure)}\r\n\r\n`, JSON.stringify(failure)];
    const separate = await readAll(new ReadableStream({
      async pull(stream) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (parts.length) stream.enqueue(new TextEncoder().encode(parts.shift()));
        else stream.close();
      },
    }));
    assert.deepStrictEqual([separate.text, separate.error.code], ["Hello", "service_unavailable"]);
    assert.match(separate.error.message, /high demand/);
    assert.strictEqual((await readAll(event("Hello"))).error.code, "network");
    assert.deepStrictEqual(await readAll(event("Hello", "STOP")), { text: "Hello" });
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log("✓ Gemini's hidden overload error and silent early endings are recognised");
}

main().then(
  () => { console.log("Stream resume tests passed"); process.exit(0); },
  (error) => { console.error(error); process.exit(1); }
);
