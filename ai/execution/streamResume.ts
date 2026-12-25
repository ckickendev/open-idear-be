// =============================================================================
//  AI EXECUTION — RESUMABLE TEXT STREAM
//  ai/execution/streamResume.ts
//
//  A provider can break off in the middle of an article (Gemini does this when
//  it is overloaded). Text is therefore released one finished block at a time.
//  After a break the unfinished block is dropped and the model continues after
//  the last block the reader already has, so nothing is cut or written twice.
// =============================================================================

import type { AIMessage } from "../provider/types";

const FENCE_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;

const CONTINUE_INSTRUCTION = [
  "The connection broke while you were writing. Everything in your previous message is already saved.",
  "Continue with the paragraph, list, table or section that comes directly after it, and go on until every remaining part of the plan is written.",
  "Do not repeat or rephrase anything that is already written, do not start again, and do not mention the interruption.",
  "Keep the same language, voice and heading style. Output only the new text.",
].join(" ");

/** Where the first finished block ends (after its blank line), or 0. A blank line inside a code block does not count. */
function endOfFirstBlock(text: string): number {
  let fence = "";
  let hasContent = false;
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    const line = text.slice(start, end);
    start = end + 1;
    const marker = FENCE_PATTERN.exec(line);
    if (marker?.[1]) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2]?.trim()) fence = "";
    }
    if (line.trim()) hasContent = true;
    else if (hasContent && !fence) return start;
  }
  return 0;
}

const normalize = (block: string): string => block.replace(/\s+/g, " ").trim().toLowerCase();

export class ResumableText {
  private pending = "";
  private released = "";
  private readonly releasedBlocks = new Set<string>();
  private skipRepeats = false;

  /** Adds streamed text and returns the blocks that are now finished. */
  push(text: string): string {
    this.pending += text;
    let ready = "";
    for (let end = endOfFirstBlock(this.pending); end > 0; end = endOfFirstBlock(this.pending)) {
      ready += this.release(this.pending.slice(0, end));
      this.pending = this.pending.slice(end);
    }
    return ready;
  }

  /** Returns what is left when the stream ends normally. */
  flush(): string {
    const rest = this.release(this.pending);
    this.pending = "";
    return rest;
  }

  /** Forgets the unfinished block and returns the messages that continue the text. */
  resume(messages: AIMessage[]): AIMessage[] {
    this.pending = "";
    if (!this.released) return messages;
    this.skipRepeats = true;
    return [
      ...messages,
      { role: "assistant", content: this.released.trimEnd() },
      { role: "user", content: CONTINUE_INSTRUCTION },
    ];
  }

  private release(block: string): string {
    const key = normalize(block);
    // A model sometimes starts by repeating the last heading or paragraph it can see
    if (this.skipRepeats && this.releasedBlocks.has(key)) return "";
    if (key) {
      this.skipRepeats = false;
      this.releasedBlocks.add(key);
    }
    this.released += block;
    return block;
  }
}
