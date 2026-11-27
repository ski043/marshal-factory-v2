import { commentEffectId, type Effect, mergeEffectId, mergeInputOf, NO_CI, RepoFullName, SandboxId, SnapshotId } from "@factory/core";
import { type Claimed, claimJob, createDatabase, type Database, loadJobProgress, loadPrHandoff, loadTurnProgress, readStream, recordIntent, recordPrResult, recordTurnFact, schema, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { jobCommentMarker, prReader } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { advanceJob } from "./advance-job";
import { noJobCrash } from "./crash";
import type { JobDeps } from "./deps";
import { EFFECTS } from "./effects";
import { observePr } from "./observe";

const HEAD = "d".repeat(40);
const sandboxId = SandboxId.parse("sbx-effects1");
const repo = RepoFullName.parse("acme/web");

class Crashed extends Error {}

describeDb("the merge and comment effects", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const attached: TurnFact[] = [
    { kind: "sandbox_reserved", name: "fx-effects" },
    { kind: "sandbox_attached", name: "fx-effects", sandboxId, snapshotId: SnapshotId.parse("snp-effects1") },
    { kind: "workspace_prepared", path: "/workspace/effects", baseSha: "e".repeat(40), mode: "clone" },
    { kind: "turn_started", runId: "trn-turn", sandboxId, deadline: new Date(Date.now() + 3_600_000) },
    { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null },
    { kind: "pr_dispatched", requestSeq: null, runId: "trn-pr-1", generation: 1 },
  ];

  async function withGreenPr() {
    const c: Started<Claimed> = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo, claimedBy: "owner" }, NO_LIMIT).then(started);
    for (const fact of attached) expect(await recordTurnFact(pg.db, await loadTurnProgress(pg.db, c.turn), fact)).toBe("recorded");
    await recordPrResult(pg.db, await loadPrHandoff(pg.db, { job: c.job, attempt: c.attempt, turn: c.turn, requestSeq: null }), { kind: "opened", number: 1, url: "https://github.com/acme/web/pull/1", headSha: HEAD }, "trn-pr-1");
    const github = new FakeGitHub();
    github.seedRepo(repo, { "README.md": "hi\n" });
    github.refs.set(`${repo}#factory/pr-1`, HEAD);
    github.pulls.push({ repo, number: 1, head: "factory/pr-1", base: "main", title: "Create hello.txt", body: "", state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
    github.checkRuns.set(HEAD, [{ id: 3, name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
    const reader = () => prReader({ appId: github.appId, privateKey: github.privateKey }, github.fetch);
    const deps: JobDeps = {
      db: pg.db,
      runId: "trn-advance-1",
      autonomy: "auto",
      tasks: { start: async () => ({ runId: "trn-x" }), status: async () => "succeeded", cancel: async () => "canceled" },
      maxRunning: NO_LIMIT,
      spendCapUsd: 60,
      llmSettleMs: 0,
      sandboxes: { terminate: async () => {} },
      deliverControl: async () => {},
      followTurn: async () => {},
      prReader: async () => reader(),
      crash: noJobCrash,
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    return { c, github, deps, reader };
  }

  const puts = (github: FakeGitHub) => github.calls.filter((call) => call.method === "PUT");
  const jobFacts = async (c: Started<Claimed>, type: string) => (await readStream(pg.db, `job:${c.job}`)).filter((e) => e.type === type);

  test("a crash after the GitHub merge records one merge.recorded and makes no second PUT", async () => {
    const { c, github, deps } = await withGreenPr();
    await advanceJob(deps, { job: c.job });
    const [decided] = (await jobFacts(c, "merge.decided")).map((e) => e.payload);
    expect(decided, "no assessment is a policy reason only, so Merge is offered").toMatchObject({ head_sha: HEAD, outcome: "handover", blockers: [] });
    const requestId = randomUUID();
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId })).toMatchObject({ ok: true });
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId: randomUUID() }), "a second press while the first is open").toMatchObject({ ok: false, refusal: "not_allowed" });

    const crashing = { ...deps, crash: (point: string) => (point === "after-github-merge" ? Promise.reject(new Crashed(point)) : undefined) };
    await expect(advanceJob(crashing, { job: c.job })).rejects.toBeInstanceOf(Crashed);
    expect(puts(github)).toHaveLength(1);
    expect(await jobFacts(c, "merge.recorded"), "the crash came before the record").toHaveLength(0);

    const gets: number[] = [];
    const counted = { ...deps, log: (msg: string, fields?: Record<string, unknown>) => void (msg === "github.reads" && gets.push(fields?.gets as number)) };
    expect(await advanceJob(counted, { job: c.job }), "Render's retry of the same run performs the same attempt again").toMatchObject({ waiting: "settled" });
    expect(Math.max(...gets), "the replay run stays within 8 GETs").toBeLessThanOrEqual(8);
    expect(puts(github), "the replay finds our merge and sends no second PUT").toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toEqual([
      { attempt: 1, number: 1, sha: github.merges[0]?.sha, via: "factory", by: null, head_sha: HEAD, method: "squash", trigger: "owner" },
    ]);
    expect((await jobFacts(c, "effect.started")).filter((e) => (e.payload as { effect_id: string }).effect_id === mergeEffectId(c.job, HEAD, { approval: requestId }))).toHaveLength(1);
    const [row] = await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect([row?.stage, row?.prState, row?.merging]).toEqual(["merged", "merged", null]);
    expect(await pg.db.select({ sha: schema.merges.sha, headSha: schema.merges.headSha, trigger: schema.merges.trigger }).from(schema.merges).where(eq(schema.merges.job, c.job))).toEqual([
      { sha: github.merges[0]?.sha ?? null, headSha: HEAD, trigger: "owner" },
    ]);
    expect(github.merges[0]).toMatchObject({ method: "squash", title: "Create hello.txt (#1)", message: `Merged by Marshal Factory after test passed at ${HEAD.slice(0, 7)}.` });
    expect(github.comments.filter((cm) => cm.body.includes(jobCommentMarker(c.job))), "one status comment, edited to the merge").toMatchObject([{ body: expect.stringContaining("Merged at") }]);
  });

  test("an owner Merge on a no-CI repo merges in the run it kicks, within 8 GETs", async () => {
    const { c, github, deps } = await withGreenPr();
    github.checkRuns.set(HEAD, []);
    const gets: number[] = [];
    const later = { ...deps, clock: () => new Date(Date.now() + 10 * 60_000), log: (msg: string, fields?: Record<string, unknown>) => void (msg === "github.reads" && gets.push(fields?.gets as number)) };
    await advanceJob(later, { job: c.job });
    expect((await jobFacts(c, "merge.decided")).map((e) => e.payload)).toMatchObject([{ outcome: "handover", blockers: [], reasons: [NO_CI, "The agent didn't report an assessment."] }]);
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId: randomUUID() })).toMatchObject({ ok: true });
    gets.length = 0;
    expect(await advanceJob(later, { job: c.job })).toMatchObject({ waiting: "settled" });
    expect(github.merges, "the full read with the rules leaves room for the merge").toHaveLength(1);
    expect(Math.max(...gets)).toBeLessThanOrEqual(8);
  });

  test("a Stop while a merge waits out a 5xx ends the merge, and the PR is never merged", async () => {
    const { c, github, deps } = await withGreenPr();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId: randomUUID() })).toMatchObject({ ok: true });
    const [wake] = await pg.db.select({ hintedAt: schema.jobWakes.hintedAt }).from(schema.jobWakes).where(eq(schema.jobWakes.job, c.job));
    expect(wake?.hintedAt, "the press hints the job, so its merge follows a read taken after it").not.toBeNull();
    github.mergeFailures.push(502);
    await advanceJob(at, { job: c.job });
    expect((await jobFacts(c, "effect.failed")).map((e) => e.payload)).toMatchObject([{ attempt: 1, next_at: expect.any(String) }]);
    expect(await recordIntent(pg.db, c.job, { kind: "stop", by: "jan", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(github.merges, "no merge after the stop").toHaveLength(0);
    expect(puts(github), "the one PUT before the stop").toHaveLength(1);
    expect((await jobFacts(c, "effect.started")).filter((e) => (e.payload as { args: { op: string } }).args.op === "merge_pr").map((e) => (e.payload as { attempt: number }).attempt)).toEqual([1]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "refused", reasons: ["The job was stopped, so the factory did not merge."] } }]);
    expect(github.pull(1).state).toBe("open");
  });

  test("a 502 to a merge that landed, then a Stop: the attempt finishes merged, recorded as the factory's, with its comment", async () => {
    const { c, github, deps } = await withGreenPr();
    let ahead = 0;
    const at = { ...deps, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId: randomUUID() })).toMatchObject({ ok: true });
    github.lostMergeAnswers.push(502);
    await advanceJob(at, { job: c.job });
    expect(github.merges, "GitHub merged though it answered 502").toHaveLength(1);
    expect(await jobFacts(c, "merge.recorded")).toHaveLength(0);
    expect(await recordIntent(pg.db, c.job, { kind: "stop", by: "jan", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(puts(github), "no PUT after the stop").toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toMatchObject([{ via: "factory", by: null, sha: github.merges[0]?.sha, trigger: "owner" }]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "merged", mergeSha: github.merges[0]?.sha } }]);
    const [row] = await pg.db.select({ stage: schema.jobs.stage }).from(schema.jobs).where(eq(schema.jobs.id, c.job));
    expect(row?.stage).toBe("merged");
    expect(github.comments.filter((cm) => cm.body.includes(jobCommentMarker(c.job)))).toMatchObject([{ body: expect.stringContaining("Merged at") }]);
  });

  test("a Stop during a merge PUT that landed but answered 502 finishes the merge as the factory's, in the same run and the next", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    let ahead = 0;
    const stopDuringPut = async () => {
      const r = reader();
      return {
        ...r,
        merge: async (...args: Parameters<typeof r.merge>) => {
          try {
            return await r.merge(...args);
          } catch (error) {
            expect(await recordIntent(pg.db, c.job, { kind: "stop", by: "jan", requestId: randomUUID(), reason: "owner" })).toMatchObject({ ok: true });
            throw error;
          }
        },
      };
    };
    const at = { ...deps, prReader: stopDuringPut, clock: () => new Date(Date.now() + ahead) };
    await advanceJob(at, { job: c.job });
    expect(await recordIntent(pg.db, c.job, { kind: "approve_merge", headSha: HEAD, by: "jan", requestId: randomUUID() })).toMatchObject({ ok: true });
    github.lostMergeAnswers.push(502);
    await advanceJob(at, { job: c.job });
    expect(github.merges, "GitHub merged though it answered 502").toHaveLength(1);
    expect((await jobFacts(c, "effect.finished")).filter((e) => (e.payload as { effect_id: string }).effect_id.startsWith("merge:")), "the run that saw the 502 cancels nothing from its stale read").toHaveLength(0);
    ahead = 60 * 60_000;
    await advanceJob(at, { job: c.job });
    await advanceJob(at, { job: c.job });
    expect(puts(github)).toHaveLength(1);
    expect((await jobFacts(c, "merge.recorded")).map((e) => e.payload)).toMatchObject([{ via: "factory", by: null, sha: github.merges[0]?.sha }]);
    expect((await jobFacts(c, "effect.finished")).map((e) => e.payload).filter((r) => (r as { effect_id: string }).effect_id.startsWith("merge:"))).toMatchObject([{ result: { kind: "merged" } }]);
  });

  test("an owner merge_pr on a no-CI head at a round cap merges, and an auto merge_pr on it returns refused", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    github.checkRuns.set(HEAD, []);
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const read = await observePr(reader(), repo, 1, { seenAt: new Map([[HEAD, new Date(Date.now() - 3_600_000)]]), now: () => new Date() });
    expect(read.checks).toEqual({ kind: "read", value: { kind: "none" } });
    const gate = { ...mergeInputOf(p, read, new Date()), limits: ["The CI fix loop used all 3 rounds."], observed: read };
    const ctx = { deps, p, reader: reader(), gate };
    const merge = (via: "auto" | "owner"): Extract<Effect, { op: "merge_pr" }> => ({ op: "merge_pr", id: mergeEffectId(c.job, HEAD, via === "auto" ? "auto" : { approval: "r1" }), number: 1, headSha: HEAD, method: "squash", via, approval: via === "auto" ? null : "r1" });

    const auto = await EFFECTS.merge_pr(ctx, merge("auto"));
    expect(auto).toMatchObject({ kind: "refused", reasons: expect.arrayContaining([NO_CI, "The CI fix loop used all 3 rounds."]) });
    expect(puts(github), "a refused auto merge sends no PUT").toHaveLength(0);
    expect(await EFFECTS.merge_pr(ctx, merge("owner"))).toEqual({ kind: "merged", mergeSha: github.merges[0]?.sha ?? "", method: "squash" });
    expect(github.merges[0]?.message).toBe(`Merged by Marshal Factory at ${HEAD.slice(0, 7)} on the owner's approval; no CI ran on this repo.`);
  });

  test("a 405 hands GitHub's message over verbatim, and a moved head is head_moved", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    const p = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const read = await observePr(reader(), repo, 1, { seenAt: undefined, now: () => new Date() });
    const ctx = { deps, p, reader: reader(), gate: { ...mergeInputOf(p, read, new Date()), observed: read } };
    const owner: Extract<Effect, { op: "merge_pr" }> = { op: "merge_pr", id: mergeEffectId(c.job, HEAD, { approval: "r1" }), number: 1, headSha: HEAD, method: "squash", via: "owner", approval: "r1" };
    github.mergeRefusal = "Pull request is in draft state";
    expect(await EFFECTS.merge_pr(ctx, owner)).toEqual({ kind: "blocked", message: "Pull request is in draft state" });
    github.mergeRefusal = null;
    github.refs.set(`${repo}#factory/pr-1`, "f".repeat(40));
    expect(await EFFECTS.merge_pr(ctx, owner)).toEqual({ kind: "head_moved" });
    expect(github.merges).toHaveLength(0);
    const byHand = { ...ctx, gate: { ...ctx.gate, observed: { ...read, state: "merged" as const, mergedSha: "b".repeat(40), mergedBy: "jan" } } };
    expect(await EFFECTS.merge_pr(byHand, owner), "a human's merge of our head is the observer's to record").toEqual({ kind: "head_moved" });
  });

  test("pr_comment refuses a number that is not the job's PR, and edits the comment it finds by marker", async () => {
    const { c, github, deps, reader } = await withGreenPr();
    const loaded = await loadJobProgress(pg.db, c.job, NO_LIMIT);
    const p = { ...loaded, pr: loaded.pr && { ...loaded.pr, observed: { fingerprint: "0".repeat(16), state: "open" as const, author: github.bot.name } } };
    const ctx = { deps, p, reader: reader(), gate: null };
    const comment = (number: number): Extract<Effect, { op: "pr_comment" }> => ({ op: "pr_comment", id: commentEffectId(c.job, number, "decided-x"), number, event: "decided", cause: "x" });
    expect(await EFFECTS.pr_comment(ctx, comment(2))).toEqual({ kind: "refused", reasons: ["#2 is not this job's pull request (#1)."] });
    expect(github.comments).toHaveLength(0);

    github.comments.push({ id: 1, number: 1, body: `${jobCommentMarker(c.job)} a human quoting the marker`, type: "User" }, { id: 2, number: 1, body: `${jobCommentMarker(c.job)}\nold`, type: "Bot" });
    expect(await EFFECTS.pr_comment(ctx, comment(1))).toEqual({ kind: "commented", commentId: 2, action: "edited" });
    expect(await EFFECTS.pr_comment(ctx, comment(1))).toEqual({ kind: "commented", commentId: 2, action: "edited" });
    expect(github.comments.map((cm) => [cm.id, cm.body.includes("old")])).toEqual([
      [1, false],
      [2, false],
    ]);
    expect(github.comments).toHaveLength(2);
  });
});
