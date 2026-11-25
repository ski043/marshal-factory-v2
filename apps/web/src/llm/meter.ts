import { foldLlmUsage, type LlmUsage, NO_LLM_USAGE } from "@factory/core";

const SKIP_LINES_OVER_CHARS = 1 << 20;

export class StreamMeter {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private skipping = false;
  private sawMessageStart = false;
  private folded: LlmUsage = NO_LLM_USAGE;

  feed(chunk: Uint8Array): void {
    let text = this.pending + this.decoder.decode(chunk, { stream: true });
    for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n")) {
      if (this.skipping) this.skipping = false;
      else this.line(text.slice(0, nl));
      text = text.slice(nl + 1);
    }
    if (text.length > SKIP_LINES_OVER_CHARS) {
      this.skipping = true;
      text = "";
    }
    this.pending = text;
  }

  get usage(): LlmUsage | null {
    return this.sawMessageStart ? this.folded : null;
  }

  private line(line: string): void {
    if (!line.startsWith("data:") || !line.includes('"message_')) return;
    let frame: { type?: unknown; message?: { usage?: unknown }; usage?: unknown };
    try {
      frame = JSON.parse(line.slice(5));
    } catch {
      return;
    }
    if (frame.type === "message_start") {
      this.sawMessageStart = true;
      this.folded = foldLlmUsage(this.folded, frame.message?.usage);
    } else if (frame.type === "message_delta") this.folded = foldLlmUsage(this.folded, frame.usage);
  }
}

export function usageOfMessage(body: string): LlmUsage | null {
  try {
    const usage = (JSON.parse(body) as { usage?: unknown }).usage;
    return usage === undefined ? null : foldLlmUsage(NO_LLM_USAGE, usage);
  } catch {
    return null;
  }
}
