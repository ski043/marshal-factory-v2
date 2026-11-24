import { closeSync, openSync, readSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DRIVER_PROTOCOL, type FollowExit, type TurnPaths } from "../protocol";
import { ownerState } from "./claim";

export interface FollowOptions {
  after: number;
  maxMs: number;
  pollMs?: number;
}

const HEAD = /^\{"v":1,"seq":(\d+),"at":"[^"]*","type":"([a-z_.]+)"/;
const isTerminal = (line: string) => HEAD.exec(line)?.[2] === "driver.finished";

/**
 * A pure viewer of a turn's log: it never starts anything. It skips `after` complete lines, then prints
 * each new complete line and holds a trailing partial until its newline arrives. It ends when it has
 * printed driver.finished, when the owner is dead and the file is drained (a torn tail is dropped),
 * or when `maxMs` has passed.
 */
export async function follow(paths: TurnPaths, opts: FollowOptions, print: (lines: string) => Promise<void>): Promise<FollowExit> {
  const pollMs = opts.pollMs ?? 200;
  const until = Date.now() + opts.maxMs;
  const reader = new LineReader(paths.log);
  const view = new View(opts.after);
  const show = async (lines: string[]) => {
    const step = view.take(lines);
    if (step.out.length) await print(`${step.out.join("\n")}\n`);
    if (step.end === "mismatch") process.stderr.write(`line ${opts.after + 1} of ${paths.log} does not carry seq ${opts.after + 1}\n`);
    return step.end;
  };
  try {
    for (;;) {
      const owner = ownerState(paths);
      if (owner.kind === "absent") return "notStarted";
      if (owner.owner.protocol !== DRIVER_PROTOCOL) return "protocolMismatch";

      const lines = reader.read();
      const end = await show(lines);
      if (end) return end === "finished" ? "finished" : "protocolMismatch";
      if (lines.length > 0) continue;

      if (owner.kind === "dead") {
        const last = await show(reader.read());
        if (last === "mismatch") return "protocolMismatch";
        return last === "finished" ? "finished" : "lost";
      }
      if (Date.now() >= until) return "paused";
      await sleep(pollMs);
    }
  } finally {
    reader.close();
  }
}

/** Skips the first `after` lines, checks that the next one is seq after + 1, and stops at the terminal line. */
class View {
  private skip: number;
  private checked = false;
  private skippedTerminal = false;

  constructor(private readonly after: number) {
    this.skip = after;
  }

  take(lines: readonly string[]): { out: string[]; end: "finished" | "mismatch" | null } {
    const out: string[] = [];
    for (const line of lines) {
      if (this.skip > 0) {
        this.skip--;
        this.skippedTerminal = isTerminal(line);
        continue;
      }
      if (!this.checked) {
        this.checked = true;
        if (Number(HEAD.exec(line)?.[1]) !== this.after + 1) return { out, end: "mismatch" };
      }
      out.push(line);
      if (isTerminal(line)) return { out, end: "finished" };
    }
    return { out, end: this.skip === 0 && !this.checked && this.skippedTerminal ? "finished" : null };
  }
}

class LineReader {
  private fd: number | null = null;
  private position = 0;
  private partial = "";
  private readonly buffer = Buffer.alloc(256 * 1024);

  constructor(private readonly path: string) {}

  /** The complete lines appended since the last call, without their newlines. */
  read(): string[] {
    if (this.fd === null) {
      try {
        this.fd = openSync(this.path, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    }
    let text = this.partial;
    for (;;) {
      const n = readSync(this.fd, this.buffer, 0, this.buffer.length, this.position);
      if (n === 0) break;
      this.position += n;
      text += this.buffer.toString("latin1", 0, n);
    }
    const end = text.lastIndexOf("\n");
    this.partial = text.slice(end + 1);
    return end === -1 ? [] : text.slice(0, end).split("\n");
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
  }
}
