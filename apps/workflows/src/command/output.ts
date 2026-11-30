import { cleanText, COMMAND_LIMITS, DISPLAY_LINE_MAX, endsInsidePem } from "@factory/core";
import type { CommandChunk } from "@factory/db";

const HOLD_CHARS = 8 * DISPLAY_LINE_MAX;
const PEM_LOOKBACK = 256;
const PEM_HELD = "-----BEGIN HELD-----";

/** A key's body may come on the other stream, so a line released beside an open key is redacted whole. */
const redactAll = (text: string) => text.replace(/[^\n]+/g, "[redacted]");

class Lines {
  private tail = "";
  private droppingTail: string | null = null;
  private open = false;
  /** The other stream was inside a key while this stream held its unfinished line, so that line is redacted. */
  private beside = false;

  push(data: string, other: Lines): string {
    let text = data;
    if (this.droppingTail !== null) {
      const newline = text.indexOf("\n");
      const seen = this.droppingTail + (newline === -1 ? text : text.slice(0, newline));
      this.open = endsInsidePem(this.held(seen));
      if (newline === -1) {
        this.droppingTail = seen.slice(-PEM_LOOKBACK);
        return "";
      }
      this.droppingTail = null;
      text = text.slice(newline);
    }
    this.tail += text;
    const end = this.tail.lastIndexOf("\n") + 1;
    if (end > 0) return this.release(end, other);
    if (this.tail.length <= HOLD_CHARS) return "";
    this.droppingTail = this.tail.slice(-PEM_LOOKBACK);
    return this.release(this.tail.length, other);
  }

  end(other: Lines): string {
    return this.release(this.tail.length, other);
  }

  insideKey(): boolean {
    return this.tail === "" ? this.open : endsInsidePem(this.held(this.tail));
  }

  noteBeside(other: Lines) {
    if (this.tail !== "" && other.insideKey()) this.beside = true;
  }

  private held(text: string): string {
    return this.open ? PEM_HELD + text : text;
  }

  private release(end: number, other: Lines): string {
    const raw = this.tail.slice(0, end);
    this.tail = this.tail.slice(end);
    if (raw === "") return "";
    const text = this.held(raw);
    this.open = endsInsidePem(text);
    const beside = this.beside;
    this.beside = false;
    const clean = cleanText(text);
    if (other.insideKey()) return redactAll(clean);
    if (!beside) return clean;
    const held = clean.indexOf("\n") + 1 || clean.length;
    return redactAll(clean.slice(0, held)) + clean.slice(held);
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
    if (this.truncated) return;
    const { out, err } = this.lines;
    this.queue(stream, this.lines[stream].push(data, stream === "out" ? err : out));
    out.noteBeside(err);
    err.noteBeside(out);
  }

  end() {
    const { out, err } = this.lines;
    if (!this.truncated) this.queue("out", out.end(err));
    if (!this.truncated) this.queue("err", err.end(out));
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
