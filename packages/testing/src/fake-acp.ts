import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";

/** One recorded frame, as the driver writes them with FACTORY_ACP_RECORD=1: `out` went to the agent, `in` came from it. */
export type AcpRecord = { dir: "in" | "out" | "report"; t: number; frame: Record<string, unknown> };

/** `bun FAKE_ACP_AGENT <fixture.jsonl>` speaks ACP on stdio by replaying a recording. */
export const FAKE_ACP_AGENT = new URL("./fake-acp.ts", import.meta.url).pathname;

export const readAcpFixture = (path: string): AcpRecord[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpRecord);

/**
 * Replays a recording in order. Before each frame the driver sent, it waits for the live driver's frame
 * and checks the method; it answers with the recorded agent frames, renumbered to the live request ids.
 * A recorded report request is sent to the live report socket, where the MCP server would have sent it.
 */
async function replay(records: AcpRecord[]): Promise<void> {
  const inbox: Record<string, unknown>[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    inbox.push(JSON.parse(line) as Record<string, unknown>);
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
  let socket: string | null = null;
  const send = (frame: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(frame)}\n`);

  for (const record of records) {
    const { frame } = record;
    if (record.dir === "out") {
      const live = await next();
      if (live.method !== frame.method) {
        process.stderr.write(`fake-acp: expected ${String(frame.method ?? "a response")}, got ${String(live.method ?? "a response")}\n`);
        process.exit(3);
      }
      if (frame.method !== undefined && frame.id !== undefined) ids.set(frame.id, live.id);
      if (live.method === "session/new" || live.method === "session/load") socket = socketOf(live) ?? socket;
    } else if (record.dir === "in") {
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
  await replay(readAcpFixture(fixture));
}
