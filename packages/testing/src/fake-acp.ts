import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** `out` went to the agent, `in` came from it. */
export type AcpRecord = { dir: "in" | "out" | "report"; t: number; frame: Record<string, unknown> };

export const FAKE_ACP_AGENT = fileURLToPath(new URL("./fake-acp.ts", import.meta.url));

export const readAcpFixture = (path: string): AcpRecord[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpRecord);

/**
 * A follow-up turn loads the session the recording created and keeps its mode, so a live session/load replays a
 * recorded session/new, and a recorded session/set_mode the live driver does not send is skipped with its response.
 */
async function replay(records: AcpRecord[], delayMs: number): Promise<void> {
  const inbox: Record<string, unknown>[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let prompt: unknown = null;
  let cancelled = false;
  const send = (frame: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line) as Record<string, unknown>;
    if (frame.method === "session/cancel") {
      cancelled = true;
      if (prompt !== null) send({ jsonrpc: "2.0", id: prompt, result: { stopReason: "cancelled" } });
      prompt = null;
      return;
    }
    inbox.push(frame);
    wake?.();
  });
  lines.on("close", () => {
    closed = true;
    wake?.();
  });
  const next = async () => {
    while (inbox.length === 0) {
      if (closed) process.exit(0);
      await new Promise<void>((resolve) => (wake = resolve));
    }
    return inbox.shift() as Record<string, unknown>;
  };

  const ids = new Map<unknown, unknown>();
  const skipped = new Set<unknown>();
  let socket: string | null = null;
  let recordedPrompt: unknown = null;
  /** Claude's session takes the next prompt after a cancel (spike 02 S3), so a steer prompt resumes the recording, answering under the new prompt's id. */
  const steered = async () => {
    const live = await next();
    if (live.method !== "session/prompt") {
      process.stderr.write(`fake-acp: expected session/prompt after session/cancel, got ${String(live.method ?? "a response")}\n`);
      process.exit(3);
    }
    prompt = live.id;
    ids.set(recordedPrompt, live.id);
    cancelled = false;
  };

  for (const record of records) {
    if (cancelled) await steered();
    const { frame } = record;
    if (record.dir === "out") {
      const live = await next();
      if (frame.method === "session/set_mode" && live.method !== frame.method) {
        inbox.unshift(live);
        skipped.add(frame.id);
        continue;
      }
      if (live.method !== frame.method && !(frame.method === "session/new" && live.method === "session/load")) {
        process.stderr.write(`fake-acp: expected ${String(frame.method ?? "a response")}, got ${String(live.method ?? "a response")}\n`);
        process.exit(3);
      }
      if (frame.method !== undefined && frame.id !== undefined) ids.set(frame.id, live.id);
      if (live.method === "session/prompt") {
        prompt = live.id;
        recordedPrompt = frame.id;
      }
      if (live.method === "session/new" || live.method === "session/load") socket = socketOf(live) ?? socket;
    } else if (record.dir === "in") {
      if (frame.method === undefined && skipped.has(frame.id)) continue;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (cancelled) await steered();
      send(frame.method === undefined && frame.id !== undefined ? { ...frame, id: ids.get(frame.id) ?? frame.id } : frame);
    } else if (socket) {
      await report(socket, frame);
    }
  }
  await new Promise(() => {});
}

function socketOf(frame: Record<string, unknown>): string | null {
  const servers = (frame.params as { mcpServers?: { env?: { name: string; value: string }[] }[] } | undefined)?.mcpServers ?? [];
  return servers.flatMap((server) => server.env ?? []).find((env) => env.name === "FACTORY_REPORT_SOCKET")?.value ?? null;
}

function report(socket: string, request: Record<string, unknown>): Promise<void> {
  return new Promise((resolve) => {
    process.chdir(dirname(socket));
    const connection = createConnection({ path: basename(socket) }, () => connection.write(`${JSON.stringify(request)}\n`));
    connection.on("data", () => {});
    connection.on("close", () => resolve());
    connection.on("error", (e) => { process.stderr.write(`fake-acp report: ${e.message}\n`); resolve(); });
  });
}

if (import.meta.main) {
  const [fixture] = process.argv.slice(2);
  if (!fixture) throw new Error("usage: fake-acp.ts <fixture.jsonl>");
  await replay(readAcpFixture(fixture), Number(process.env.FAKE_ACP_DELAY_MS ?? 0));
}
