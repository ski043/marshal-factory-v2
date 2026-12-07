import { actorOf, agentQuestionId, AttemptNumber, CommandId, controlIdOf, RepoFullName, SandboxId, factoryEventId, type JobId, jobId, reportMoveId, settleMoveId, type StageMove, TurnId } from "@factory/core";
import { checksFinished, checksStarted, answerRecorded, attemptStarted, attentionDismissed, commandRequested, controlRequested, driverChanged, baseRefreshed, jobClaimed, jobStageChanged, prFailed, prOpened, sandboxAttached, workspacePrepared } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, getTableColumns, sql } from "drizzle-orm";
import { loadJobProgress } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database, type Tx } from "./pool";
import { ATTEMPT_RESET, checkRebuild, JOB_WIDE, ProjectionError, rebuild } from "./projections";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { moveStage as moveJobStage } from "./stage";
import { lensSlotOf } from "./attempts";
import { retryFailedJob } from "./retry-fixture";
import { attempts, events, jobs } from "./schema";
import { append, insertEvents, type NewEvent, VersionConflict } from "./store";
import { appendTurnLines } from "./turn-log";
import { attemptStream, jobStream } from "./streams";

const source = "test";

describeDb("jobs projection", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const newJob = () => jobId("linear", `FAC-${randomUUID().slice(0, 8)}`);
  const row = async (id: JobId) => (await pg.db.select().from(jobs).where(eq(jobs.id, id)))[0];

  const claim = (tx: Tx, id: JobId, key = "FAC-1") =>
    append(tx, jobStream(id), [{ type: jobClaimed, source, payload: { key, title: "Sort the list", repo: "acme/web" } }], { expectedVersion: 0 });

  const startAttempt = (tx: Tx, id: JobId, n: number) => insertEvents(tx, attemptStream(id, AttemptNumber.parse(n)), [{ type: attemptStarted, source, payload: {} }], { expectedVersion: 0 });

  const moveStage = (id: JobId, move: StageMove) => pg.db.transaction((tx) => moveJobStage(tx, id, move));

  test("a claim, an attempt and applied stage moves build the job's row", async () => {
    const id = newJob();
    const claimed = await pg.db.transaction(async (tx) => {
      const [event] = await claim(tx, id, "FAC-7");
      await startAttempt(tx, id, 1);
      return event!;
    });
    expect(await row(id), "a claimed job starts queued at its claim").toEqual({
      id,
      source: "linear",
      key: "FAC-7",
      title: "Sort the list",
      repo: "acme/web",
      stage: "queued",
      stageAt: claimed.createdAt,
      stageEventId: null,
      attempt: 1,
      task: null,
      prNumber: null,
      prUrl: null,
      prHead: null,
      question: null,
      stopRequestedAt: null,
      prState: null,
      checks: null,
      evidence: null,
      prHeadOwned: null,
      prMergeable: null,
      rounds: { ciFix: 0, conflict: 0, review: 0 },
      decision: null,
      merging: null,
      retry: null,
      dismissedItem: null,
      driver: null,
      driverSince: null,
      driverActiveAt: null,
      harness: "claude",
      model: null,
    });

    const at = new Date(claimed.createdAt.getTime() + 1_000);
    expect(await moveStage(id, { stage: "triage", at, eventId: "report-1", branch: "factory/FAC-7" })).toEqual({ outcome: "apply", cause: "report" });
    expect(await row(id)).toMatchObject({ stage: "triage", stageAt: at, stageEventId: "report-1" });
  });

  test("a move decideStage refuses or skips leaves the row; only the refusal is recorded", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const before = (await row(id))!;
    const later = new Date(before.stageAt.getTime() + 1_000);

    expect(await moveStage(id, { stage: "merged", at: later, eventId: "report-1" })).toMatchObject({ outcome: "refuse" });
    expect(await moveStage(id, { stage: "triage", at: new Date(0), eventId: "report-2" })).toMatchObject({ outcome: "skip", reason: "stale" });
    expect(await row(id)).toEqual(before);
    expect((await readStream(pg.db, jobStream(id))).map((e) => e.type)).toEqual(["job.claimed", "job.stage_refused"]);
  });

  test("a factory cause applies through the same path", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    const at = new Date(Date.now() + 1_000);
    expect(await moveStage(id, { stage: "failed", at, eventId: factoryEventId("turn_failed", id, 1) })).toEqual({ outcome: "apply", cause: "turn_failed" });
    expect(await row(id)).toMatchObject({ stage: "failed" });
  });

  test("base.refreshed moves attempts.base_sha", async () => {
    const id = newJob();
    const attempt = attemptStream(id, AttemptNumber.parse(1));
    const turn = TurnId.parse(`turn_${"h".repeat(24)}`);
    await pg.db.transaction(async (tx) => {
      await claim(tx, id);
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attempt, [{ type: workspacePrepared, source, payload: { path: "/workspace/FAC-1", base_sha: "a".repeat(40), mode: "clone" } }]);
      await insertEvents(tx, attempt, [{ type: baseRefreshed, source, payload: { turn_id: turn, base_sha: "b".repeat(40) } }]);
    });
    const [kept] = await pg.db.select({ baseSha: attempts.baseSha, workspacePath: attempts.workspacePath }).from(attempts).where(eq(attempts.job, id));
    expect(kept).toEqual({ baseSha: "b".repeat(40), workspacePath: "/workspace/FAC-1" });
    expect(await lensSlotOf(pg.db, id), "no sandbox is attached yet").toBeNull();
    await pg.db.transaction((tx) => insertEvents(tx, attempt, [{ type: sandboxAttached, source, payload: { name: `fx-${"a".repeat(24)}`, sandbox_id: "sbx-abc123", snapshot_id: "snp-abc123" } }]));
    expect(await lensSlotOf(pg.db, id), "the Lens reads the refreshed base").toEqual({ attempt: AttemptNumber.parse(1), sandboxId: SandboxId.parse("sbx-abc123"), workspace: "/workspace/FAC-1", base: "b".repeat(40) });
    expect(await lensSlotOf(pg.db, id, AttemptNumber.parse(2))).toBeNull();
  });

  test("a second claim of the same job loses on the stream version", async () => {
    const id = newJob();
    await pg.db.transaction((tx) => claim(tx, id));
    await expect(pg.db.transaction((tx) => claim(tx, id))).rejects.toBeInstanceOf(VersionConflict);
  });

  test("a failing projection leaves neither the event nor a row", async () => {
    const id = newJob();
    const orphan = pg.db.transaction((tx) =>
      insertEvents(tx, jobStream(id), [{ type: jobStageChanged, source, payload: { from: "queued", to: "triage", cause: "report", move_id: "r", at: new Date().toISOString() } }]),
    );
    await expect(orphan, "a stage change for a job never claimed").rejects.toBeInstanceOf(ProjectionError);
    await expect(pg.db.transaction((tx) => startAttempt(tx, id, 1)), "an attempt for a job never claimed").rejects.toBeInstanceOf(ProjectionError);
    expect(await readStream(pg.db, jobStream(id))).toEqual([]);
    expect(await readStream(pg.db, attemptStream(id, AttemptNumber.parse(1)))).toEqual([]);
    expect(await row(id)).toBeUndefined();
  });

  test("a rolled-back claim leaves neither the event nor a row", async () => {
    const id = newJob();
    const rolledBack = pg.db.transaction(async (tx) => {
      await claim(tx, id);
      throw new Error("the task crashed after claiming");
    });
    await expect(rolledBack).rejects.toThrow("the task crashed after claiming");
    expect(await readStream(pg.db, jobStream(id))).toEqual([]);
    expect(await row(id)).toBeUndefined();
  });

  test("rebuild from the log reproduces the projection exactly", async () => {
    for (const [n, attempts] of [[1, 1], [2, 2], [3, 0]] as const) {
      const id = newJob();
      await pg.db.transaction(async (tx) => {
        await claim(tx, id, `FAC-${n}`);
        for (let a = 1; a <= attempts; a++) await startAttempt(tx, id, a);
      });
      const at = new Date(Date.now() + n * 1_000);
      if (n !== 3) await moveStage(id, { stage: "triage", at, eventId: `report-${n}` });
      if (n === 2) await moveStage(id, { stage: "implementing", at: new Date(at.getTime() + 500), eventId: `report-${n}b`, branch: "factory/FAC-2-a2" });
    }
    const snapshot = await pg.db.select().from(jobs).orderBy(asc(jobs.id));
    const { rows: counted } = await pg.pool.query<{ n: number }>("select count(*)::int as n from events");

    await pg.db.update(jobs).set({ stage: "merged", title: "drifted" });
    await pg.db.insert(jobs).values({ id: "linear:STRAY-1", source: "linear", key: "STRAY-1", title: "no events", repo: "acme/web", stage: "queued", stageAt: new Date(), stageEventId: null, attempt: 0 });

    expect(await rebuild(pg.db), "every event is replayed").toBe(counted[0]!.n);
    expect(await pg.db.select().from(jobs).orderBy(asc(jobs.id))).toEqual(snapshot);
  });

  test("pr.opened sets pr_number, pr_url and pr_head, and db:rebuild reproduces them", async () => {
    const id = newJob();
    const head = "a".repeat(40);
    await pg.db.transaction(async (tx) => {
      await append(tx, jobStream(id), [{ type: jobClaimed, source, payload: { key: "FAC-9", title: "Sort the list", repo: "acme/web", task: "Sort the list\nby date" } }], { expectedVersion: 0 });
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [
        { type: prOpened, source, payload: { turn_id: TurnId.parse(`turn_${"b".repeat(24)}`), number: 12, url: "https://github.com/acme/web/pull/12", head_sha: head } },
      ]);
    });
    const opened = { task: "Sort the list\nby date", prNumber: 12, prUrl: "https://github.com/acme/web/pull/12", prHead: head };
    expect(await row(id)).toMatchObject(opened);

    await pg.db.update(jobs).set({ task: null, prNumber: null, prUrl: null, prHead: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect(await row(id)).toMatchObject(opened);
  });

  test("pr.failed sets the factory question, and a move out of waiting clears it", async () => {
    const id = newJob();
    const turn = TurnId.parse(`turn_${"c".repeat(24)}`);
    const fail = (reason: "no_changes" | "open_failed") => [{ type: prFailed, source, payload: { turn_id: turn, reason, detail: "the turn changed no files against abc" } }];
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-11");
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), fail("open_failed"));
    });
    expect((await row(id))?.question, "a failure Retry PR can fix asks nothing").toBeNull();

    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), fail("no_changes")));
    await moveStage(id, { stage: "waiting", at: new Date(Date.now() + 1_000), eventId: factoryEventId("pr_result", "waiting", turn) });
    const asked = {
      id: `q:${turn}:pr`,
      source: "factory",
      text: "No PR: the turn changed no files (the turn changed no files against abc). The agent finished without editing any file. Tell it what to change.",
      options: [],
      turn,
    };
    expect(await row(id)).toMatchObject({ stage: "waiting", question: asked });

    await pg.db.update(jobs).set({ question: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect((await row(id))?.question, "db:rebuild reproduces the question").toMatchObject(asked);

    await moveStage(id, { stage: "queued", at: new Date(Date.now() + 2_000), eventId: factoryEventId("resume", asked.id) });
    expect(await row(id)).toMatchObject({ stage: "queued", question: null });
  });

  test("a waiting report ingested in one batch with an earlier report keeps its question after both moves", async () => {
    const id = newJob();
    const turn = TurnId.parse(`turn_${"d".repeat(24)}`);
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-12");
      await startAttempt(tx, id, 1);
    });
    await pg.db.transaction(async (tx) => {
      const rows = await appendTurnLines(tx, { job: id, turn }, [
        { kind: "event", seq: 1, event: { type: "stage.reported", payload: { stage: "implementing", summary: "renaming" } } },
        { kind: "event", seq: 2, event: { type: "stage.reported", payload: { stage: "waiting", summary: "two fit", question: { text: "Which name?", options: ["a", "b"] } } } },
      ]);
      for (const row of rows) await moveJobStage(tx, id, { stage: row.event.type === "stage.reported" ? row.event.payload.stage : "triage", at: row.createdAt, eventId: reportMoveId(turn, row.seq) });
    });
    expect(await row(id)).toMatchObject({ stage: "waiting", question: { id: `q:${turn}:2`, source: "agent", text: "Which name?", options: ["a", "b"] } });
  });

  const turnOf = (c: string) => TurnId.parse(`turn_${c.repeat(24)}`);
  const opened = (turn: TurnId, number: number) => ({ type: prOpened, source, payload: { turn_id: turn, number, url: `https://github.com/acme/web/pull/${number}`, head_sha: "a".repeat(40) } });

  async function retriedJob() {
    const id = newJob();
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, `FAC-${id.slice(-8)}`);
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [opened(turnOf("e"), 21)]);
    });
    await pg.db.update(jobs).set({ prState: "open", checks: { kind: "read", value: { head: "a".repeat(40), checks: [] } } as never, prHeadOwned: true, prMergeable: "mergeable", stopRequestedAt: new Date(), rounds: { ciFix: 1, conflict: 2, review: 3 }, decision: { headSha: "a".repeat(40), outcome: "handover", blockers: [], reasons: [] }, merging: "merge:x" }).where(eq(jobs.id, id));
    await moveStage(id, { stage: "failed", at: new Date(), eventId: settleMoveId("stop", id, 1) });
    const retry = await retryFailedJob(pg.db, id);
    return { id, ...retry };
  }

  test("attempt.started applies ATTEMPT_RESET and keeps the earlier attempt's sandbox window", async () => {
    const { id, record } = await retriedJob();
    expect(await row(id)).toMatchObject({ ...ATTEMPT_RESET, attempt: 2, stage: "queued", stageEventId: `retry:${id}#2` });
    const kept = await pg.db.select({ n: attempts.n, keepUntil: attempts.keepUntil }).from(attempts).where(eq(attempts.job, id)).orderBy(asc(attempts.n));
    expect(kept).toEqual([{ n: 1, keepUntil: new Date(record.keepSandboxUntil) }, { n: 2, keepUntil: null }]);
  });

  test("checks.finished keeps the attempt's latest checks on jobs.evidence, and db:rebuild reproduces it", async () => {
    const id = newJob();
    const head = "a".repeat(40);
    const finished = (sha: string, passed: boolean) => ({
      type: checksFinished,
      source,
      payload: { jobKey: "FAC-11", attempt: 1, repo: "acme/web", sha, clean: true, producer: "runner", source: "recipe", error: null, checks: [{ name: "test", command: "bun test", exitCode: passed ? 0 : 1, startedAt: new Date(0).toISOString(), durationMs: 5, outputTail: "", passed }] },
    }) as const;
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-11");
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [finished("b".repeat(40), false), finished(head, true)]);
    });
    expect((await row(id))?.evidence).toMatchObject({ sha: head, attempt: 1, producer: "runner", source: "recipe", checks: [{ name: "test", passed: true, exitCode: 0, durationMs: 5 }] });
    expect((await checkRebuild(pg.db)).tables.find((t) => t.table === "jobs")!.differing[id], "db:rebuild --check").toBeUndefined();
    await pg.db.update(jobs).set({ evidence: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect((await row(id))?.evidence?.sha).toBe(head);
  });

  test("a late checks result for a superseded head does not replace the newer head's on jobs.evidence", async () => {
    const id = newJob();
    const [older, newer] = ["a".repeat(40), "b".repeat(40)];
    const begun = (sha: string) => ({ type: checksStarted, source, payload: { sha, run_id: `trn-${sha.slice(0, 4)}` } }) as const;
    const finished = (sha: string) => ({
      type: checksFinished,
      source,
      payload: { jobKey: "FAC-12", attempt: 1, repo: "acme/web", sha, clean: true, producer: "runner", source: "recipe", error: null, checks: [{ name: "test", command: "bun test", exitCode: 0, startedAt: new Date(0).toISOString(), durationMs: 5, outputTail: "", passed: true }] },
    }) as const;
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-12");
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [begun(older), begun(newer), finished(newer), finished(older)]);
    });
    expect((await row(id))?.evidence?.sha).toBe(newer);
    expect((await checkRebuild(pg.db)).tables.find((t) => t.table === "jobs")!.differing[id], "db:rebuild --check").toBeUndefined();
  });

  test("a newer head's result recorded before its start still replaces the older head's on jobs.evidence", async () => {
    const id = newJob();
    const [older, newer] = ["c".repeat(40), "d".repeat(40)];
    const finished = (sha: string) => ({
      type: checksFinished,
      source,
      payload: { jobKey: "FAC-13", attempt: 1, repo: "acme/web", sha, clean: true, producer: "runner", source: "recipe", error: null, checks: [{ name: "test", command: "bun test", exitCode: 0, startedAt: new Date(0).toISOString(), durationMs: 5, outputTail: "", passed: true }] },
    }) as const;
    await pg.db.transaction(async (tx) => {
      await claim(tx, id, "FAC-13");
      await startAttempt(tx, id, 1);
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [
        { type: checksStarted, source, payload: { sha: older, run_id: "trn-old" } },
        finished(older),
        finished(newer),
        { type: checksStarted, source, payload: { sha: newer, run_id: "trn-new" } },
      ]);
    });
    expect((await row(id))?.evidence?.sha).toBe(newer);
    expect((await checkRebuild(pg.db)).tables.find((t) => t.table === "jobs")!.differing[id], "db:rebuild --check").toBeUndefined();
  });

  test("a late pr.opened or pr.failed from attempt 1 after attempt 2 started changes no row", async () => {
    const { id } = await retriedJob();
    const before = await row(id);
    await pg.db.transaction((tx) =>
      insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [
        opened(turnOf("f"), 22),
        { type: prFailed, source, payload: { turn_id: turnOf("g"), reason: "no_changes", detail: "the turn changed no files" } },
      ]),
    );
    expect(await row(id)).toEqual(before);
  });

  test("db:rebuild reproduces jobs.dismissed_item, and attempt 1's late dismiss changes no row", async () => {
    const { id } = await retriedJob();
    const dismissed = (attempt: number, item_key: string) => ({ type: attentionDismissed, source, payload: { attempt, item_key, by: "user:owner", request_id: randomUUID() }, idempotencyKey: `dismiss:${id}:${item_key}` });
    await pg.db.transaction((tx) => insertEvents(tx, jobStream(id), [dismissed(1, `failed:${id}#1:stop:${id}#1`)]));
    expect((await row(id))?.dismissedItem, "attempt 2 shows its own item").toBeNull();
    const key = `review:${id}#2:${"b".repeat(40)}`;
    await pg.db.transaction((tx) => insertEvents(tx, jobStream(id), [dismissed(2, key)]));
    expect((await row(id))?.dismissedItem).toBe(key as never);

    await pg.db.update(jobs).set({ dismissedItem: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect((await row(id))?.dismissedItem, "db:rebuild").toBe(key as never);
  });

  test("jobs.driver_active_at moves on the driver's own steer, interrupt, answer and command, not on another person's, and db:rebuild reproduces it", async () => {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const id = c.job;
    const [alice, bob] = [actorOf("alice"), actorOf("bob")];
    const onJob = async (type: NewEvent["type"], payload: Record<string, unknown>) => (await pg.db.transaction((tx) => insertEvents(tx, jobStream(id), [{ type, source, payload }])))[0]!.createdAt;
    const onAttempt = async (type: NewEvent["type"], payload: Record<string, unknown>) => (await pg.db.transaction((tx) => insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type, source, payload }])))[0]!.createdAt;
    const control = (kind: "steer" | "interrupt", by: string) => ({ control_id: controlIdOf(kind, new Date(), randomUUID()), kind, text: kind === "steer" ? "go" : null, reason: "owner", by, request_id: randomUUID() });
    const answer = (by: string) => ({ question_id: agentQuestionId(c.turn, 2), option: 0, text: "", by, request_id: randomUUID() });
    const command = (by: string) => ({ id: CommandId.parse(`cmd_${"a".repeat(23)}${by === alice ? "b" : "c"}`), text: "ls", by, request_id: randomUUID() });
    const activeAt = async () => (await row(id))?.driverActiveAt ?? null;
    const lastActiveAt = async () => (await loadJobProgress(pg.db, id, NO_LIMIT)).driver?.lastActiveAt ?? null;

    const since = await onJob(driverChanged, { attempt: 1, how: "take_over", driver: alice, previous: null, note: null, by: alice, request_id: randomUUID() });
    expect(await row(id)).toMatchObject({ driver: alice, driverSince: since, driverActiveAt: since });
    let last = since;
    const steps: [string, () => Promise<Date>, boolean][] = [
      ["another person's steer", () => onJob(controlRequested, control("steer", bob)), false],
      ["the driver's steer", () => onJob(controlRequested, control("steer", alice)), true],
      ["the driver's interrupt", () => onJob(controlRequested, control("interrupt", alice)), true],
      ["another person's answer", () => onJob(answerRecorded, answer(bob)), false],
      ["the driver's answer", () => onJob(answerRecorded, answer(alice)), true],
      ["another person's command", () => onAttempt(commandRequested, command(bob)), false],
      ["the driver's command", () => onAttempt(commandRequested, command(alice)), true],
    ];
    for (const [name, write, moves] of steps) {
      const at = await write();
      if (moves) last = at;
      expect(await activeAt(), name).toEqual(last);
      expect(await lastActiveAt(), `${name}: the fold agrees`).toEqual(last);
    }

    const stored = await row(id);
    expect((await checkRebuild(pg.db)).tables.find((t) => t.table === "jobs")!.differing[id], "db:rebuild --check").toBeUndefined();
    await pg.db.update(jobs).set({ driverActiveAt: null }).where(eq(jobs.id, id));
    await rebuild(pg.db);
    expect(await row(id), "db:rebuild").toEqual(stored);
  });

  test("a hand back and a move to failed or merged clear the driver", async () => {
    const take = (id: JobId, by: string) => pg.db.transaction((tx) => insertEvents(tx, jobStream(id), [{ type: driverChanged, source, payload: { attempt: 1, how: "take_over", driver: by, previous: null, note: null, by, request_id: randomUUID() } }]));
    const cleared = { driver: null, driverSince: null, driverActiveAt: null };
    const back = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await take(back.job, actorOf("alice"));
    await pg.db.transaction((tx) => insertEvents(tx, jobStream(back.job), [{ type: driverChanged, source, payload: { attempt: 1, how: "hand_back", driver: null, previous: actorOf("alice"), note: null, by: actorOf("alice"), request_id: randomUUID() } }]));
    expect(await row(back.job)).toMatchObject(cleared);

    const failed = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    await take(failed.job, actorOf("alice"));
    await pg.db.transaction((tx) => moveJobStage(tx, failed.job, { stage: "failed", at: new Date(), eventId: settleMoveId("stop", failed.job, 1) }));
    expect(await row(failed.job)).toMatchObject(cleared);
  });

  test("job.claimed with harness and model writes jobs.harness and jobs.model, and an old job.claimed without them reads claude and null", async () => {
    const codex = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner", harness: "codex", model: "gpt-6.2-sol" }, NO_LIMIT));
    expect(await row(codex.job)).toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });

    const old = newJob();
    await pg.db.transaction((tx) => claim(tx, old, "FAC-OLD"));
    await pg.db.execute(sql`update events set payload = payload - 'harness' - 'model' where stream = ${jobStream(old)} and type = 'job.claimed'`);
    const [stored] = await pg.db.select({ payload: events.payload }).from(events).where(and(eq(events.stream, jobStream(old)), eq(events.type, "job.claimed")));
    expect(stored!.payload, "the claim is stored as one written before P4-5").toEqual({ key: "FAC-OLD", title: "Sort the list", repo: "acme/web" });

    await pg.db.update(jobs).set({ harness: "grok", model: "grok-4.6" }).where(eq(jobs.id, old));
    expect((await checkRebuild(pg.db)).tables.find((t) => t.table === "jobs")!.differing[old]?.sort(), "db:rebuild --check").toEqual(["harness", "model"]);
    await rebuild(pg.db);
    expect(await row(old)).toMatchObject({ harness: "claude", model: null });
    expect(await row(codex.job), "db:rebuild keeps a new claim's harness").toMatchObject({ harness: "codex", model: "gpt-6.2-sol" });
  });

  test("db:rebuild equals the live projection with an attempt 2 in the log", async () => {
    const { id } = await retriedJob();
    const live = { job: await row(id), attempts: await pg.db.select().from(attempts).where(eq(attempts.job, id)).orderBy(asc(attempts.n)) };
    const check = await checkRebuild(pg.db);
    expect(check.tables.map((t) => ({ table: t.table, keys: Object.keys(t.differing).filter((key) => key.startsWith(id)) })), "db:rebuild --check, the live check's script").toEqual([
      { table: "jobs", keys: [] },
      { table: "attempts", keys: [] },
      { table: "members", keys: [] },
    ]);
    expect(await row(id), "the check writes no stored row").toEqual(live.job);
    await pg.db.update(jobs).set({ title: "drifted" }).where(eq(jobs.id, id));
    expect((await checkRebuild(pg.db)).tables[0]!.differing[id], "a stored row the log does not give is reported with its column").toEqual(["title"]);
    await rebuild(pg.db);
    expect({ job: await row(id), attempts: await pg.db.select().from(attempts).where(eq(attempts.job, id)).orderBy(asc(attempts.n)) }).toEqual(live);
  });
});

describe("the attempt rule", () => {
  test("every jobs column is in ATTEMPT_RESET or JOB_WIDE, and none is in both", () => {
    const reset = Object.keys(ATTEMPT_RESET);
    expect([...reset, ...JOB_WIDE].sort()).toEqual(Object.keys(getTableColumns(jobs)).sort());
    expect(reset.filter((column) => (JOB_WIDE as readonly string[]).includes(column))).toEqual([]);
  });
});
