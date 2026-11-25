import { foldLlmUsage, type LlmUsage, NO_LLM_USAGE } from "@factory/core";

const SKIP_LINES_OVER_CHARS = 1 << 20;

export interface Metered {
  usage: LlmUsage | null;
  model: string | null;
  sawFinalUsage: boolean;
}

export const NOTHING_METERED: Metered = { usage: null, model: null, sawFinalUsage: false };

export class StreamMeter {
  private readonly decoder = new TextDecoder();
  private pending = "";
  private skipping = false;
  private sawMessageStart = false;
  private sawFinalUsage = false;
  private model: string | null = null;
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

  get metered(): Metered {
    if (!this.sawMessageStart) return NOTHING_METERED;
    return { usage: this.folded, model: this.model, sawFinalUsage: this.sawFinalUsage };
  }

  private line(line: string): void {
    if (!line.startsWith("data:") || !line.includes('"message_')) return;
    let frame: { type?: unknown; message?: { usage?: unknown; model?: unknown }; usage?: unknown };
    try {
      frame = JSON.parse(line.slice(5));
    } catch {
      return;
    }
    if (frame.type === "message_start") {
      this.sawMessageStart = true;
      this.model = typeof frame.message?.model === "string" ? frame.message.model : null;
      this.folded = foldLlmUsage(this.folded, frame.message?.usage);
    } else if (frame.type === "message_delta" && this.sawMessageStart) {
      const folded = foldLlmUsage(this.folded, frame.usage);
      if (folded !== this.folded) this.sawFinalUsage = true;
      this.folded = folded;
    }
  }
}

export function meteredMessage(body: string): Metered {
  let message: { usage?: unknown; model?: unknown };
  try {
    message = JSON.parse(body);
  } catch {
    return NOTHING_METERED;
  }
  const usage = foldLlmUsage(NO_LLM_USAGE, message?.usage);
  if (usage === NO_LLM_USAGE) return NOTHING_METERED;
  return { usage, model: typeof message.model === "string" ? message.model : null, sawFinalUsage: true };
}
