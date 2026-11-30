import { COMMAND_LIMITS, DISPLAY_LINE_MAX, PEM_BLOCK, sanitizeDisplay, scrubText } from "@factory/core";
import type { CommandChunk } from "@factory/db";

const HOLD_CHARS = 8 * DISPLAY_LINE_MAX;

const PEM_CLOSED = /-----END [A-Z0-9 ]+-----$/;
const PEM_HELD = "-----BEGIN HELD-----";

const endsInsidePem = (text: string) => {
  const last = [...text.matchAll(PEM_BLOCK)].at(-1)?.[0];
  return last !== undefined && !PEM_CLOSED.test(last);
};

/** Released whole lines at a time, so a sequence or a secret split across exec chunks is cleaned whole. */
class Lines {
  private tail = "";
  private inPem = false;
  private dropping = false;

  push(data: string): string {
    let text = data;
    if (this.dropping) {
      const newline = text.indexOf("\n");
      if (newline === -1) return "";
      this.dropping = false;
      text = text.slice(newline);
    }
    this.tail += text;
    const end = this.tail.lastIndexOf("\n") + 1;
    if (end > 0) return this.release(end);
    if (this.tail.length <= HOLD_CHARS) return "";
    this.dropping = true;
    return this.release(this.tail.length);
  }

  end(): string {
    return this.release(this.tail.length);
  }

  private release(end: number): string {
    const raw = this.tail.slice(0, end);
    this.tail = this.tail.slice(end);
    if (raw === "") return "";
    const clean = sanitizeDisplay(raw);
    const scrubbed = this.inPem ? PEM_HELD + clean : clean;
    this.inPem = endsInsidePem(scrubbed);
    return scrubText(scrubbed);
  }
}

const cutToBytes = (text: string, max: number) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
};

function* piecesOf(text: string, max: number): Generator<string> {
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield text.slice(at, end);
    at = end;
  }
}

export class Output {
  private readonly lines = { out: new Lines(), err: new Lines() };
  private pending: CommandChunk[] = [];
  bytes = 0;
  truncated = false;

  push(stream: "out" | "err", data: string) {
    if (!this.truncated) this.queue(stream, this.lines[stream].push(data));
  }

  end() {
    for (const stream of ["out", "err"] as const) if (!this.truncated) this.queue(stream, this.lines[stream].end());
  }

  take(): CommandChunk[] {
    const chunks = this.pending.flatMap((chunk) => [...piecesOf(chunk.text, COMMAND_LIMITS.chunkBytes)].map((text) => ({ stream: chunk.stream, text })));
    this.pending = [];
    return chunks;
  }

  private queue(stream: "out" | "err", clean: string) {
    if (clean === "") return;
    const text = cutToBytes(clean, COMMAND_LIMITS.outputBytes - this.bytes);
    if (text !== clean) this.truncated = true;
    this.bytes += Buffer.byteLength(text);
    const last = this.pending.at(-1);
    if (last?.stream === stream) last.text += text;
    else if (text !== "") this.pending.push({ stream, text });
  }
}
