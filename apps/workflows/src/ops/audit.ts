import { factoryEventId, type TurnId, turnOpensPr, turnStateOf } from "@factory/core";
import { type Db, loadTurnProgress, readStream, schema } from "@factory/db";
import { driverHost, type DriverHostOptions } from "@factory/driver/host";
import { lineRejected, parseLine, stageReported, type TurnEvent } from "@factory/events";
import type { SandboxClient } from "@factory/sandbox";
import { eq } from "drizzle-orm";

const toEvent = (raw: string): TurnEvent => {
  const line = parseLine(raw);
  return line.kind === "event" ? line.event : { type: lineRejected.type, payload: { type: line.type, reason: line.reason, detail: line.detail } };
};

export async function auditTurn(deps: { db: Db; sandboxes: SandboxClient; driver: DriverHostOptions }, turn: TurnId, { terminate = false } = {}) {
  const p = await loadTurnProgress(deps.db, turn);
  if (p.sandbox.state !== "attached") throw new Error(`turn ${turn} has no sandbox to audit`);
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };

  const file = (await driverHost(deps.sandboxes, p.sandbox.sandboxId, deps.driver).readLog(turn)).split("\n").filter(Boolean);
  const fileSeqs = file.map((raw) => parseLine(raw).seq);
  const rows = await readStream(deps.db, `turn:${turn}`, 0, 100_000);
  check(fileSeqs.every((seq, i) => seq === i + 1), "the file's seqs are 1..N");
  check(rows.every((row, i) => row.streamVersion === i + 1), "the stream's versions are 1..N");
  check(rows.length === file.length, `the stream holds ${rows.length} lines and the file ${file.length}`);
  const mismatch = file.findIndex((raw, i) => {
    const event = toEvent(raw);
    return rows[i]?.type !== event.type || !Bun.deepEquals(rows[i]?.payload, event.payload);
  });
  check(mismatch === -1, `line ${mismatch + 1} differs between the file and the stream`);
  const keys = rows.map((row) => row.idempotencyKey);
  check(new Set(keys).size === keys.length && keys.every((key, i) => key === `turn:${turn}#${i + 1}`), "each line's key appears once, as turn:<id>#<seq>");

  const facts = (await readStream(deps.db, `attempt:${p.job.id}#${p.attempt}`, 0, 10_000)).filter((e) => (e.payload as { turn_id?: string }).turn_id === turn);
  const count = (type: string) => facts.filter((e) => e.type === type).length;
  check(count("turn.ended") === 1, `${count("turn.ended")} turn.ended facts`);
  const outcome = p.turn.life.phase === "ended" ? p.turn.life.outcome : null;
  if (outcome === "done") {
    const automatic = facts.filter((e) => e.type === "pr.dispatched" && ((e.payload as { generation?: number }).generation ?? 1) === 1).length;
    const expected = turnOpensPr(p.turn) ? 1 : 0;
    check(automatic === expected, `${automatic} generation 1 pr.dispatched facts, expected ${expected}`);
  }

  const reports = rows.filter((row) => row.type === stageReported.type).map((row) => ({ seq: row.streamVersion, stage: (row.payload as { stage: string }).stage }));
  const jobFacts = await readStream(deps.db, `job:${p.job.id}`, 0, 10_000);
  const moveId = (e: (typeof jobFacts)[number]) => (e.payload as { move_id?: string }).move_id ?? "";
  const moves = jobFacts
    .filter((e) => moveId(e).startsWith(`report:${turn}:`))
    .map((e) => ({ type: e.type, seq: Number((e.payload as { move_id: string }).move_id.split(":").at(-1)), to: (e.payload as { to: string }).to }));
  check(Bun.deepEquals(moves.map((m) => m.seq), reports.map((r) => r.seq)), "one stage move per stage report, in order");
  const [jobRow] = await deps.db.select().from(schema.jobs).where(eq(schema.jobs.id, p.job.id));
  const [turnRow] = await deps.db.select().from(schema.turns).where(eq(schema.turns.id, turn));
  const applied = moves.filter((m) => m.type === "job.stage_changed").at(-1);
  const prResultIds = (["pr", "waiting"] as const).map((stage) => factoryEventId("pr_result", stage, turn));
  const prResult = jobFacts.filter((e) => e.type === "job.stage_changed" && prResultIds.includes(moveId(e))).at(-1);
  const expected = prResult ? { stage: (prResult.payload as { to: string }).to, by: "PR result" } : applied ? { stage: applied.to, by: "report" } : null;
  if (expected && outcome === "done") check(jobRow?.stage === expected.stage, `the job's stage is ${jobRow?.stage}, the last applied ${expected.by} ${expected.stage}`);
  check(turnRow?.state === turnStateOf(p.turn.life) && turnRow?.lastSeq === rows.length, "the turns projection matches the facts");

  // The driver runs the agent as FACTORY_AGENT_USER when set, else as runner; empty means no separate user, so nothing to tell apart.
  const ps = await deps.sandboxes.exec(p.sandbox.sandboxId, 'u="${FACTORY_AGENT_USER-runner}"; [ -n "$u" ] && ps -o pid,stat,args --no-headers -u "$u" 2>/dev/null || true');
  const runnerProcesses = ps.stdout.split("\n").filter(Boolean);
  if (outcome) check(runnerProcesses.length === 0, `${runnerProcesses.length} agent-user processes outlive the ended turn`);

  if (terminate) await deps.sandboxes.terminate(p.sandbox.sandboxId);
  return {
    pass: failures.length === 0,
    failures,
    turn,
    job: p.job.id,
    sandboxId: p.sandbox.sandboxId,
    terminated: terminate,
    outcome,
    lines: { file: file.length, stream: rows.length },
    types: rows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.type]: (acc[row.type] ?? 0) + 1 }), {}),
    reports,
    moves,
    facts: facts.map((e) => e.type),
    jobStage: jobRow?.stage ?? null,
    runnerProcesses,
    turnRow: turnRow ? { state: turnRow.state, runId: turnRow.runId, generation: turnRow.generation, lastSeq: turnRow.lastSeq, costUsd: turnRow.costUsd, sessionCostUsd: turnRow.sessionCostUsd } : null,
  };
}
