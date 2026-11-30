import { cleanText, COMMAND_LIMITS, DISPLAY_LINE_MAX, endsInsidePem } from "@factory/core";
import type { CommandChunk } from "@factory/db";

const HOLD_CHARS = 8 * DISPLAY_LINE_MAX;
const PEM_LOOKBACK = 256;
const PEM_HELD = "-----BEGIN HELD-----";

interface PemState {
  open: boolean;
}

class Lines {
  private tail = "";
  private droppingTail: string | null = null;

  constructor(private readonly pem: PemState) {}

  push(data: string): string {
    let text = data;
    if (this.droppingTail !== null) {
      const newline = text.indexOf("\n");
      const seen = this.droppingTail + (newline === -1 ? text : text.slice(0, newline));
      this.pem.open = endsInsidePem(this.held(seen));
      if (newline === -1) {
        this.droppingTail = seen.slice(-PEM_LOOKBACK);
        return "";
      }
      this.droppingTail = null;
      text = text.slice(newline);
    }
    this.tail += text;
    const end = this.tail.lastIndexOf("\n") + 1;
    if (end > 0) return this.release(end);
    if (this.tail.length <= HOLD_CHARS) return "";
    this.droppingTail = this.tail.slice(-PEM_LOOKBACK);
    return this.release(this.tail.length);
  }

  end(): string {
    return this.release(this.tail.length);
  }

  private held(text: string): string {
    return this.pem.open ? PEM_HELD + text : text;
  }

  private release(end: number): string {
    const raw = this.tail.slice(0, end);
    this.tail = this.tail.slice(end);
    if (raw === "") return "";
    const text = this.held(raw);
    this.pem.open = endsInsidePem(text);
    return cleanText(text);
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
  private readonly pem: PemState = { open: false };
  private readonly lines = { out: new Lines(this.pem), err: new Lines(this.pem) };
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
