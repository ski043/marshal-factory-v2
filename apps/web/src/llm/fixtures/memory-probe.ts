import { createDatabase, sealingKeysFrom } from "@factory/db";
import { randomUUID } from "node:crypto";
import { handleLlm, LLM_LIMITS, noOpenCalls } from "../proxy";
import { scanJson } from "../request";
import { CLI_MAIN_CALL } from "./cli-requests";

export interface ProbeCall {
  token: string;
  bytes: number;
  items: number;
  decodedAs: "latin1" | "utf8";
}

export interface Probe {
  databaseUrl: string;
  encryptionKey: string;
  calls: ProbeCall[];
}

export interface ProbeResult {
  statuses: number[];
  growthBytes: number;
  peakHeldBytes: number;
  baselineBytes: number;
}

const FILL_MARK = "@@fill@@";
const CHUNK = 64 * 1024;

function body(call: ProbeCall): Uint8Array {
  const shape = structuredClone(CLI_MAIN_CALL);
  shape.system[1]!.text += " — → \u{1F600}";
  const pair = shape.messages.slice(4, 6);
  const itemsOf = (value: unknown) => {
    const scan = scanJson(Buffer.from(JSON.stringify(value)), { maxItems: Infinity, maxDepth: 1_000 });
    return scan.kind === "ok" ? scan.items : 0;
  };
  const perPair = itemsOf(pair) - 1;
  const repeats = Math.max(0, Math.floor((call.items - itemsOf(shape)) / perPair));
  for (let i = 0; i < repeats; i += 1) shape.messages.push(...structuredClone(pair));
  (shape.messages[0]!.content[0] as { text: string }).text += FILL_MARK;
  const [head, tail] = JSON.stringify(shape).split(FILL_MARK) as [string, string];
  const before = Buffer.from(call.decodedAs === "utf8" ? `${head}\\u2014` : head);
  const after = Buffer.from(tail);
  const out = Buffer.alloc(Math.max(call.bytes, before.byteLength + after.byteLength), "x");
  out.set(before, 0);
  out.set(after, out.byteLength - after.byteLength);
  return out;
}

const chunked = (bytes: Uint8Array) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, at + CHUNK));
      at += CHUNK;
    },
  });
};

const probe: Probe = JSON.parse(process.env.PROBE ?? "");
const { db, end } = createDatabase(probe.databaseUrl, 4);
const key = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: probe.encryptionKey });
const openCalls = noOpenCalls();
let peakHeld = 0;
const sample = () => {
  peakHeld = Math.max(peakHeld, openCalls.bufferedBytes);
};

const HOLDING_ANTHROPIC = `
let held = Promise.withResolvers();
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.body) for await (const _ of request.body);
    console.log("arrived");
    await held.promise;
    return new Response('event: message_start\\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1,"output_tokens":1}}}\\n\\n', { headers: { "content-type": "text/event-stream" } });
  },
});
console.log(server.port);
for await (const _ of console) { held.resolve(); held = Promise.withResolvers(); }
`;
const anthropic = Bun.spawn([process.execPath, "-e", HOLDING_ANTHROPIC], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const lines = (async function* () {
  const reader = anthropic.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    pending += decoder.decode(value, { stream: true });
    for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
      yield pending.slice(0, nl);
      pending = pending.slice(nl + 1);
    }
  }
})();
const port = Number((await lines.next()).value);

let arrived = 0;
let expected = 1;
const releaseWhenAllArrived = () => {
  if (arrived < expected) return;
  arrived = 0;
  anthropic.stdin.write("release\n");
  anthropic.stdin.flush();
};
void (async () => {
  for await (const _ of lines) {
    sample();
    arrived += 1;
    releaseWhenAllArrived();
  }
})();

/** Parsing and serializing run synchronously, so only another thread sees the RSS peak inside them. */
function rssSampler() {
  const shared = new Float64Array(new SharedArrayBuffer(16));
  const code = "onmessage = (e) => { const s = e.data; while (s[0] === 0) s[1] = Math.max(s[1], process.memoryUsage().rss); postMessage(0); };";
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })));
  worker.postMessage(shared);
  return async () => {
    shared[0] = 1;
    await new Promise((resolve) => (worker.onmessage = resolve));
    worker.terminate();
    return shared[1]!;
  };
}

const deps = {
  db,
  key,
  anthropicKey: "sk-ant-probe",
  upstream: `http://127.0.0.1:${port}`,
  fetch,
  capNanoUsd: 1e15,
  limits: LLM_LIMITS,
  clock: () => new Date(),
  newId: randomUUID,
  log: () => {},
  openCalls,
};
const request = (token: string, bytes: Uint8Array) =>
  new Request("http://factory.test/api/llm/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": String(bytes.byteLength) },
    body: chunked(bytes),
  });

const warm = probe.calls[0]!;
await (await handleLlm(request(warm.token, body({ ...warm, bytes: 100_000, items: 2_000 })), deps)).body?.cancel();

const bodies = probe.calls.map(body);
expected = probe.calls.length;
const stopSampler = rssSampler();
await Bun.sleep(20);
Bun.gc(true);
const baseline = process.memoryUsage().rss;
const sampler = setInterval(sample, 1);
const responses = await Promise.all(
  probe.calls.map(async (call, i) => {
    const response = await handleLlm(request(call.token, bodies[i]!), deps);
    if (response.status !== 200) {
      expected -= 1;
      releaseWhenAllArrived();
    }
    return response;
  }),
);
clearInterval(sampler);
sample();
const result: ProbeResult = {
  statuses: responses.map((r) => r.status),
  growthBytes: (await stopSampler()) - baseline,
  peakHeldBytes: peakHeld,
  baselineBytes: baseline,
};
for (const response of responses) await response.body?.cancel();
anthropic.kill();
await end();
console.log(JSON.stringify(result));
