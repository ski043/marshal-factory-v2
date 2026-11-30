import { JobId, sanitizeDisplay, scrubText } from "@factory/core";
import { type Db, lensSlotOf, schema } from "@factory/db";
import { and, desc, eq } from "drizzle-orm";
import { DRIVER_DIST } from "@factory/driver/host";
import { createLens, type DiffFile, type InspectorTimings, LENS_LIMITS, loadLensScript, type LensSlot, shellQuote as q, WorkspacePath } from "@factory/driver/lens";
import type { SandboxApi, SandboxClient } from "@factory/sandbox";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export const SpikeLensInput = z.strictObject({
  job: JobId,
  phase: z.enum(["live", "resume", "check", "during", "hostile"]),
  waitMinutes: z.number().int().min(0).max(35).default(25),
  suspendedForMinutes: z.number().int().min(0).max(30).default(0),
  reads: z.number().int().min(1).max(20).default(10),
});

const PROBE_KIB = [8, 64, 256, 1_024, 4_096];

export interface SpikeLensDeps {
  db: Db;
  api: SandboxApi;
  sandboxes: SandboxClient;
  clock: () => Date;
}

type Read = { verb: string; ms: number; ok: boolean; refusal?: string; timings?: InspectorTimings; files?: number };

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t = performance.now();
  const value = await run();
  return { ms: Math.round(performance.now() - t), value };
}

async function gitState(sandboxes: SandboxClient, slot: LensSlot, marker: string) {
  const ws = q(slot.workspace);
  const out = await sandboxes.exec(slot.sandboxId, `cd ${ws} && find .git -printf '%p %s %m %T@\\n' | sort | sha256sum | cut -c1-16 && echo --- && find .git -newer ${q(marker)} | head -50`);
  const [fingerprint = "", newer = ""] = out.stdout.split("---\n");
  return { fingerprint: fingerprint.trim(), newer: newer.split("\n").filter(Boolean) };
}

async function sizeProbe(sandboxes: SandboxClient, slot: LensSlot) {
  const probes: { kib: number; ok: boolean; ms: number; detail?: string }[] = [];
  for (const kib of PROBE_KIB) {
    const body = Array.from({ length: kib * 16 }, () => `// ${"x".repeat(60)}`).join("\n");
    const command = `wc -c <<'PROBE_EOF'\n${body}\nPROBE_EOF\n`;
    try {
      const { ms, value } = await timed(() => sandboxes.exec(slot.sandboxId, command, { timeoutMs: 120_000 }));
      probes.push({ kib, ok: value.exitCode === 0 && Number(value.stdout.trim()) >= body.length, ms, detail: value.stdout.trim() || value.stderr.trim().slice(-300) });
    } catch (error) {
      probes.push({ kib, ok: false, ms: 0, detail: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      break;
    }
  }
  return probes;
}

async function addAllOnCopy(sandboxes: SandboxClient, slot: LensSlot) {
  const copy = `/tmp/lens-spike-copy-${randomBytes(4).toString("hex")}`;
  const script = [
    "set -e",
    `cp -a ${q(slot.workspace)} ${copy}`,
    `D=$(mktemp -d) && mkdir $D/objects $D/refs && printf 'ref: refs/heads/x\\n' > $D/HEAD && printf '[core]\\n\\trepositoryformatversion = 0\\n' > $D/config`,
    `touch ${copy}.marker && sleep 1`,
    `export GIT_DIR=$D GIT_WORK_TREE=${copy} GIT_INDEX_FILE=$D/index GIT_OBJECT_DIRECTORY=$D/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=${copy}/.git/objects GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null`,
    `cd ${copy} && git read-tree ${q(slot.base)}`,
    "t0=$(date +%s%N); git -c core.hooksPath=/dev/null -c safe.directory=* add -A; t1=$(date +%s%N)",
    `echo "add_ms=$(( (t1 - t0) / 1000000 ))"`,
    `echo "freshened=$(find ${copy}/.git -newer ${copy}.marker -type f | wc -l)"`,
    `echo "files=$(git ls-files | wc -l) bytes=$(du -sb --exclude=.git ${copy} | cut -f1)"`,
    `rm -rf ${copy} ${copy}.marker $D`,
  ].join("\n");
  const out = await sandboxes.exec(slot.sandboxId, script, { timeoutMs: 300_000 });
  return { exitCode: out.exitCode, report: out.stdout.trim(), stderr: out.stderr.trim().slice(-500) };
}

async function waitSuspended(sandboxes: SandboxClient, slot: LensSlot, minutes: number, suspendedForMinutes: number) {
  const started = Date.now();
  const seen: { at: number; status: string }[] = [];
  while (Date.now() - started < minutes * 60_000) {
    const { status } = await sandboxes.get(slot.sandboxId);
    if (seen.at(-1)?.status !== status) seen.push({ at: Math.round((Date.now() - started) / 1000), status });
    if (status === "suspended") {
      const suspendedAt = Date.now();
      while (Date.now() - suspendedAt < suspendedForMinutes * 60_000) {
        const now = (await sandboxes.get(slot.sandboxId)).status;
        if (seen.at(-1)?.status !== now) seen.push({ at: Math.round((Date.now() - started) / 1000), status: now });
        await sleep(30_000);
      }
      return { suspended: true, waitedS: Math.round((Date.now() - started) / 1000), suspendedS: Math.round((Date.now() - suspendedAt) / 1000), seen };
    }
    await sleep(15_000);
  }
  return { suspended: false, waitedS: Math.round((Date.now() - started) / 1000), seen };
}

export const PLANTED = `\u001b[31mred\u001b[0m admin\u202Egnp.exe <script>alert(1)</script> sft1.turn_${"q".repeat(24)}.${"Z".repeat(43)}\n`;

/** On a copy, without a lock the agent may hold at the moment of the copy. */
async function handDiff(sandboxes: SandboxClient, slot: LensSlot) {
  const copy = `/tmp/lens-hand-${randomBytes(4).toString("hex")}`;
  const git = "git -c safe.directory='*'";
  return sandboxes.exec(slot.sandboxId, `cp -a ${q(slot.workspace)} ${copy} && rm -f ${copy}/.git/index.lock && cd ${copy} && ${git} add -A && ${git} diff --cached --no-color --no-renames --no-ext-diff --no-textconv ${q(slot.base)}; rm -rf ${copy}`);
}

const hunkLinesOf = (patch: string) => patch.split("\n").filter((line) => /^(@@|[+ -])/.test(line) && !/^(\+\+\+|---) /.test(line));

async function check(deps: SpikeLensDeps, slot: LensSlot, lens: ReturnType<typeof createLens>) {
  const ws = q(slot.workspace);
  await deps.sandboxes.writeFile(slot.sandboxId, "/tmp/lens-planted", PLANTED);
  await deps.sandboxes.execOrThrow(slot.sandboxId, `install -o runner -g runner -m 0644 /tmp/lens-planted ${ws}/LENS_PLANTED.txt && rm -f /tmp/lens-planted`);
  const hand = await handDiff(deps.sandboxes, slot);
  const diff = await lens.diff(slot);
  if (!diff.ok) return { equal: false, diff, hand: hand.stdout };
  const rendered = diff.value.files.flatMap((file) => file.hunks.flatMap((hunk) => [hunk.header, ...hunk.lines.map((line) => `${{ add: "+", del: "-", ctx: " " }[line.kind]}${line.text}`)]));
  const expected = hunkLinesOf(hand.stdout).map((line) => scrubText(sanitizeDisplay(line)));
  const planted = diff.value.files.find((file) => file.path === "LENS_PLANTED.txt");
  return { equal: JSON.stringify(rendered) === JSON.stringify(expected), files: diff.value.files.map((file) => [file.path, file.status, file.additions, file.deletions]), planted, handRaw: hunkLinesOf(hand.stdout).filter((line) => line.includes("gnp.exe")) };
}

const PEM = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=", "LENSSPIKENOTAREALKEY", "-----END OPENSSH PRIVATE KEY-----"];
const HOSTILE = ["LENS_PEM.txt", "LENS_LOCKED.txt", "lens-nested/"];

async function hostile(deps: SpikeLensDeps, slot: LensSlot, lens: ReturnType<typeof createLens>) {
  const ws = q(slot.workspace);
  const marker = `/tmp/lens-spike-marker-${randomBytes(4).toString("hex")}`;
  await deps.sandboxes.execOrThrow(
    slot.sandboxId,
    [
      `cd ${ws}`,
      `printf '%s\\n' ${PEM.map(q).join(" ")} > LENS_PEM.txt`,
      "printf 'locked\\n' > LENS_LOCKED.txt && chmod 000 LENS_LOCKED.txt",
      "mkdir -p lens-nested && git -C lens-nested init -q && printf 'x\\n' > lens-nested/x.txt",
      "chown -R runner:runner LENS_PEM.txt LENS_LOCKED.txt lens-nested",
      `touch ${q(marker)} && sleep 1.1`,
    ].join(" && "),
  );
  const gitBefore = await gitState(deps.sandboxes, slot, marker);
  const diff = await lens.diff(slot);
  const tree = await lens.tree(slot, "work");
  const gitAfter = await gitState(deps.sandboxes, slot, marker);
  const left = await deps.sandboxes.exec(slot.sandboxId, `ls -d /tmp/factory-lens-* 2>/dev/null | wc -l; cd ${ws} && rm -rf ${HOSTILE.map(q).join(" ")} ${q(marker)}`);
  const planted = diff.ok ? diff.value.files.filter((file) => HOSTILE.includes(file.path)) : [];
  return {
    diffOk: diff.ok,
    planted: planted.map((file) => ({ path: file.path, notices: file.notices, lines: file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text)) })),
    others: diff.ok ? diff.value.files.length - planted.length : null,
    nestedInTree: tree.ok ? (tree.value.entries.find((entry) => entry.path === "lens-nested/") ?? null) : tree,
    git: { before: gitBefore.fingerprint, after: gitAfter.fingerprint, unchanged: gitBefore.fingerprint === gitAfter.fingerprint && gitAfter.newer.length === 0, newer: gitAfter.newer },
    scratchDirsLeft: Number(left.stdout.trim()),
  };
}

const turnStateOf = async (db: Db, job: JobId) =>
  (
    await db
      .select({ id: schema.turns.id, state: schema.turns.state })
      .from(schema.turns)
      .innerJoin(schema.jobs, and(eq(schema.jobs.id, schema.turns.job), eq(schema.jobs.attempt, schema.turns.attempt)))
      .where(eq(schema.turns.job, job))
      .orderBy(desc(schema.turns.n))
      .limit(1)
  )[0] ?? null;

/** Waits for the job's turn to run, then reads beside it: a hand `git diff` and the Lens diff back to back, and diffs until the turn ends. */
async function during(deps: SpikeLensDeps, input: z.output<typeof SpikeLensInput>) {
  const started = Date.now();
  let slot = await lensSlotOf(deps.db, input.job);
  let turn = await turnStateOf(deps.db, input.job);
  while ((!slot || turn?.state !== "running") && Date.now() - started < 5 * 60_000) {
    await sleep(500);
    slot = await lensSlotOf(deps.db, input.job);
    turn = await turnStateOf(deps.db, input.job);
  }
  if (!slot || turn?.state !== "running") return { outcome: "no_running_turn" as const, turn };
  const lens = createLens(deps.api, { clock: deps.clock, script: () => loadLensScript(DRIVER_DIST) });
  const render = (files: DiffFile[]) => files.flatMap((file) => file.hunks.flatMap((hunk) => [hunk.header, ...hunk.lines.map((line) => `${{ add: "+", del: "-", ctx: " " }[line.kind]}${line.text}`)]));
  const pairs: { handAt: string; lensAt: string; equal: boolean; files: unknown }[] = [];
  const beside: { at: string; turn: string | null; ok: boolean; files: number | null; ms: number }[] = [];
  while (beside.length < 180) {
    const state = (await turnStateOf(deps.db, input.job))?.state ?? null;
    if (beside.length % 5 === 0) {
      const handAt = new Date().toISOString();
      const hand = await handDiff(deps.sandboxes, slot);
      const diff = await lens.diff(slot);
      const expected = hunkLinesOf(hand.stdout).map((line) => scrubText(sanitizeDisplay(line)));
      pairs.push({ handAt, lensAt: new Date().toISOString(), equal: diff.ok && JSON.stringify(render(diff.value.files)) === JSON.stringify(expected), files: diff.ok ? diff.value.files.map((file) => [file.path, file.status, file.additions, file.deletions]) : diff });
    }
    const { ms, value } = await timed(() => lens.diff(slot));
    beside.push({ at: new Date().toISOString(), turn: state, ok: value.ok, files: value.ok ? value.value.files.length : null, ms });
    if (state !== "running") break;
    await sleep(1_000);
  }
  return { outcome: "during" as const, slot, turn: turn.id, pairs, beside };
}

export async function spikeLens(deps: SpikeLensDeps, input: z.output<typeof SpikeLensInput>) {
  if (input.phase === "during") return during(deps, input);
  const slot = await lensSlotOf(deps.db, input.job);
  if (!slot) return { outcome: "no_sandbox" as const };
  const script = loadLensScript(DRIVER_DIST);
  let last: InspectorTimings | undefined;
  const lens = createLens(deps.api, { clock: deps.clock, script: () => script, limits: { wallMs: 120_000 }, onTimings: (t) => (last = t) });
  const reads: Read[] = [];
  const read = async (verb: string, run: () => Promise<{ ok: boolean; refusal?: string; value?: unknown }>) => {
    last = undefined;
    const { ms, value } = await timed(run);
    const files = value.ok && value.value && typeof value.value === "object" && "files" in value.value ? (value.value.files as unknown[]).length : undefined;
    reads.push({ verb, ms, ok: value.ok, ...(value.ok ? {} : { refusal: value.refusal }), ...(last ? { timings: last } : {}), ...(files === undefined ? {} : { files }) });
    return value;
  };

  if (input.phase === "check") return { outcome: "checked" as const, slot, check: await check(deps, slot, createLens(deps.api, { clock: deps.clock, script: () => script })) };
  if (input.phase === "hostile") return { outcome: "hostile" as const, slot, script: script.sha12, hostile: await hostile(deps, slot, createLens(deps.api, { clock: deps.clock, script: () => script })) };

  const before = await deps.sandboxes.get(slot.sandboxId);
  const suspend = input.phase === "resume" ? await waitSuspended(deps.sandboxes, slot, input.waitMinutes, input.suspendedForMinutes) : null;
  const statusBeforeRead = input.phase === "resume" ? (await deps.sandboxes.get(slot.sandboxId)).status : before.status;
  const first = await read("diff (first exec)", () => lens.diff(slot));

  const marker = `/tmp/lens-spike-marker-${randomBytes(4).toString("hex")}`;
  const whoami = await deps.sandboxes.exec(slot.sandboxId, `id -u; node --version; git --version; touch ${q(marker)}; sleep 1.1`);
  const gitBefore = await gitState(deps.sandboxes, slot, marker);
  const tree = await read("tree work", () => lens.tree(slot, "work"));
  const firstPath = tree.ok && "value" in tree ? (tree.value as { entries: { path: string; changed: string | null }[] }).entries.find((entry) => entry.changed !== "deleted")?.path : undefined;
  for (let i = 0; reads.length < input.reads + 1; i++) {
    const kind = i % 4;
    if (kind === 0) await read("diff", () => lens.diff(slot));
    else if (kind === 1) await read("tree base", () => lens.tree(slot, "base"));
    else if (kind === 2 && firstPath) await read("file work", () => lens.file(slot, WorkspacePath.parse(firstPath), "work"));
    else await read("tree work", () => lens.tree(slot, "work"));
  }
  const gitAfter = await gitState(deps.sandboxes, slot, marker);

  const probes = input.phase === "live" ? await sizeProbe(deps.sandboxes, slot) : [];
  const addAll = input.phase === "live" ? await addAllOnCopy(deps.sandboxes, slot) : null;
  await deps.sandboxes.exec(slot.sandboxId, `rm -f ${q(marker)}`);

  return {
    outcome: "measured" as const,
    phase: input.phase,
    slot,
    script: { sha12: script.sha12, bytes: script.code.length },
    limits: LENS_LIMITS,
    sandbox: { statusAtStart: before.status, statusBeforeRead, suspend },
    exec: { uid: whoami.stdout.split("\n")[0], versions: whoami.stdout.split("\n").slice(1, 3) },
    resumeMs: input.phase === "resume" ? (reads[0]?.ms ?? null) : null,
    firstRead: first.ok ? "ok" : first.refusal,
    reads,
    git: { before: gitBefore.fingerprint, after: gitAfter.fingerprint, unchanged: gitBefore.fingerprint === gitAfter.fingerprint && gitAfter.newer.length === 0, newer: gitAfter.newer },
    probes,
    addAllOnCopy: addAll,
  };
}
