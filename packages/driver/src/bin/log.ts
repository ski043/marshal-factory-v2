import { type AgentEvent, clip, encodeLine, LineProtocolError, SUMMARY_MAX } from "@factory/events";
import { closeSync, fstatSync, fsyncSync, openSync, writeSync } from "node:fs";
import type { Secrets } from "./secrets";

/** One write(2) per line on an O_APPEND descriptor. */
export class LogWriter {
  private seq = 0;
  private written = 0;

  private constructor(
    private readonly fd: number,
    private readonly secrets: Secrets,
  ) {}

  /** Refuses a non-empty log: a second incarnation must never renumber a turn. */
  static open(path: string, secrets: Secrets): LogWriter {
    const fd = openSync(path, "a", 0o644);
    if (fstatSync(fd).size !== 0) {
      closeSync(fd);
      throw new Error(`${path} already holds lines; a turn's log has one writer, ever`);
    }
    return new LogWriter(fd, secrets);
  }

  get lastSeq(): number {
    return this.seq;
  }

  get bytes(): number {
    return this.written;
  }

  event(event: AgentEvent, at: Date): number {
    const seq = this.seq + 1;
    const line = Buffer.from(`${encodeOrNotice(seq, at, this.secrets.event(event))}\n`, "latin1");
    for (let written = 0; written < line.length; ) written += writeSync(this.fd, line, written);
    this.seq = seq;
    this.written += line.length;
    return seq;
  }

  close(): void {
    fsyncSync(this.fd);
    closeSync(this.fd);
  }
}

function encodeOrNotice(seq: number, at: Date, event: AgentEvent): string {
  try {
    return encodeLine(seq, at, event);
  } catch (error) {
    if (!(error instanceof LineProtocolError)) throw error;
    const message = clip(error.message, SUMMARY_MAX);
    if (event.type === "driver.finished") {
      return encodeLine(seq, at, { type: "driver.finished", payload: { stop: "error", stopped_by: null, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, error: message } });
    }
    return encodeLine(seq, at, { type: "driver.notice", payload: { level: "error", code: error.code === "oversize" ? "line_too_long" : "bad_event", message } });
  }
}
