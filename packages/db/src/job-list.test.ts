import { awakeSeconds, type HarnessId, RepoFullName, SandboxId, SnapshotId } from "@factory/core";
import type { ParsedLine } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type JobListFilter, jobListQuery, listJobs, NO_JOB_FILTER } from "./job-list";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";
import { spendSummary } from "./spend";
import { appendTurnLines } from "./turn-log";
import { loadTurnProgress, recordTurnFact, type TurnFact } from "./turns";

const web = RepoFullName.parse("acme/web");
const api = RepoFullName.parse("acme/api");
const HOUR = 3_600_000;

describeDb("the jobs list and the spend summary", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
    await seedRepo(pg.db, web);
    await seedRepo(pg.db, api);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = (task: string, repo: RepoFullName, harness: HarnessId = "claude", model: string | null = null) =>
    claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task, repo, claimedBy: "test", harness, model }, NO_LIMIT).then(started);

  const finished = (input: number, output: number): ParsedLine => ({ kind: "event", seq: 1, event: { type: "driver.finished", payload: { stop: "end_turn", stopped_by: null, tokens: { input, output, cache_read: 0, cache_write: 0 }, error: null } } });

  async function run(job: Awaited<ReturnType<typeof claim>>, line: ParsedLine, costUsd: number | null) {
    const sandboxId = SandboxId.parse(`sbx-${job.turn.slice(-8)}`);
    const facts: TurnFact[] = [
      { kind: "sandbox_attached", name: `fx-${job.turn.slice(-6)}`, sandboxId, snapshotId: SnapshotId.parse("snp-list1") },
      { kind: "turn_started", runId: `trn-${job.turn.slice(-6)}`, sandboxId, deadline: new Date(Date.now() + HOUR) },
    ];
    for (const fact of facts) await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), fact);
    await pg.db.transaction((tx) => appendTurnLines(tx, { job: job.job, turn: job.turn }, [line]));
    await recordTurnFact(pg.db, await loadTurnProgress(pg.db, job.turn), { kind: "turn_ended", outcome: "done", lastSeq: 1, costUsd });
  }

  let first: Awaited<ReturnType<typeof claim>>;
  let second: Awaited<ReturnType<typeof claim>>;
  let third: Awaited<ReturnType<typeof claim>>;
  let fourth: Awaited<ReturnType<typeof claim>>;
  let startedAt: Date;

  beforeAll(async () => {
    startedAt = new Date();
    first = await claim("Price the turn", web);
    second = await claim("Count the tokens", api, "codex", "gpt-6.2-sol");
    third = await claim("Say nothing", api, "cursor");
    fourth = await claim("Never start", web, "claude", "claude-opus-5-5");
    await run(first, finished(1000, 50), 0.3);
    await run(second, finished(2000, 100), null);
    await run(third, finished(0, 0), null);
  });

  describe("listJobs", () => {
    const ids = async (filter: Partial<JobListFilter>) => (await listJobs(pg.db, { filter: { ...NO_JOB_FILTER, ...filter }, after: null, limit: 50 })).rows.map((r) => r.id);

    test("lists every job newest claim first, with its spend", async () => {
      const { rows, next } = await listJobs(pg.db, { filter: NO_JOB_FILTER, after: null, limit: 50 });
      expect(rows.map((r) => r.id)).toEqual([fourth.job, third.job, second.job, first.job]);
      expect(next).toBeNull();
      const row = rows.find((r) => r.id === first.job)!;
      expect(row).toMatchObject({ title: "Price the turn", repo: web, harness: "claude", model: null, stage: "queued" });
      expect(row.spend.model).toEqual({ usd: 0.3, tokens: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0 }, unpricedTokens: null, unmeteredTurns: 0 });
      expect(awakeSeconds(row.spend.awake, Date.now() + HOUR), "attach to turn end, plus the idle tail").toBeGreaterThanOrEqual(900);
      expect(row.lastActivityAt.getTime(), "the turn's end is later than the claim").toBeGreaterThan(row.claimedAt.getTime());
    });

    test("each filter narrows the list", async () => {
      expect(await ids({ repo: api })).toEqual([third.job, second.job]);
      expect(await ids({ harness: "codex" })).toEqual([second.job]);
      expect(await ids({ model: { kind: "named", model: "claude-opus-5-5" } })).toEqual([fourth.job]);
      expect(await ids({ model: { kind: "default" } }), "the default model is a null model").toEqual([third.job, first.job]);
      expect(await ids({ group: "active" })).toHaveLength(4);
      expect(await ids({ group: "failed" })).toEqual([]);
      expect(await ids({ source: "github" })).toEqual([]);
      expect(await ids({ repo: web, harness: "claude", model: { kind: "default" } }), "filters combine").toEqual([first.job]);
    });

    test("the activity period matches the last stage move or turn, not the claim", async () => {
      expect(await ids({ activity: { from: new Date(Date.now() - HOUR), to: new Date(Date.now() + HOUR) } })).toHaveLength(4);
      expect(await ids({ activity: { from: new Date(Date.now() - 2 * HOUR), to: startedAt } })).toEqual([]);
    });

    test("pages walk every job once, in order", async () => {
      const seen: string[] = [];
      let after = null;
      do {
        const page: Awaited<ReturnType<typeof listJobs>> = await listJobs(pg.db, { filter: NO_JOB_FILTER, after, limit: 1 });
        seen.push(...page.rows.map((r) => r.id));
        after = page.next;
      } while (after !== null);
      expect(seen).toEqual([fourth.job, third.job, second.job, first.job]);
    });

    test("the newest-claim order and the page cursor read jobs_claimed in order, with no sort", async () => {
      const after = { claimedUs: "1800000000000000", id: first.job };
      for (const page of [{ after: null }, { after }]) {
        const plan = await pg.db.transaction(async (tx) => {
          await tx.execute(sql`set local enable_seqscan = off`);
          await tx.execute(sql`set local enable_sort = off`);
          const { rows } = await tx.execute<{ "QUERY PLAN": string }>(sql`explain ${jobListQuery(tx, { filter: NO_JOB_FILTER, limit: 50, ...page })}`);
          return rows.map((r) => r["QUERY PLAN"]).join("\n");
        });
        expect(plan).toContain("Index Scan using jobs_claimed");
        expect(plan).not.toContain("Sort");
      }
    });
  });

  describe("spendSummary", () => {
    test("adds the turns that ended in the period and the sandbox time awake in it, by harness, model and repo", async () => {
      const now = new Date(Date.now() + HOUR);
      const summary = await spendSummary(pg.db, { from: new Date(startedAt.getTime() - HOUR), to: now }, now);
      expect(summary.total.turns, "a turn that never started is not a turn of the period").toBe(3);
      expect(summary.total.model).toEqual({ usd: 0.3, tokens: { input: 3000, output: 150, cacheRead: 0, cacheWrite: 0 }, unpricedTokens: { input: 2000, output: 100, cacheRead: 0, cacheWrite: 0 }, unmeteredTurns: 1 });
      expect(summary.total.computeSeconds).toBeGreaterThanOrEqual(3 * 900);
      expect(summary.total.computeSeconds).toBeLessThan(3 * 960);
      expect(summary.byHarness.map((g) => [g.harness, g.line.turns])).toEqual([
        ["claude", 1],
        ["codex", 1],
        ["cursor", 1],
      ]);
      expect(summary.byModel.map((g) => [g.harness, g.model])).toEqual([
        ["claude", null],
        ["codex", "gpt-6.2-sol"],
        ["cursor", null],
      ]);
      expect(summary.byRepo.map((g) => [g.repo, g.line.turns, g.line.model.unmeteredTurns])).toEqual([
        [web, 1, 0],
        [api, 2, 1],
      ]);
    });

    test("over a period that holds every job, the compute equals the jobs list's per-job compute", async () => {
      const now = new Date(Date.now() + 10 * 60_000);
      const summary = await spendSummary(pg.db, { from: new Date(startedAt.getTime() - HOUR), to: now }, now);
      const { rows } = await listJobs(pg.db, { filter: NO_JOB_FILTER, after: null, limit: 50 });
      expect(summary.total.computeSeconds).toBe(rows.reduce((total, row) => total + awakeSeconds(row.spend.awake, now.getTime()), 0));
    });

    test("a period after the idle tail holds no compute, and one before the turns holds nothing", async () => {
      const later = new Date(Date.now() + 2 * HOUR);
      const after = await spendSummary(pg.db, { from: new Date(Date.now() + HOUR), to: later }, later);
      expect(after.total).toEqual({ model: { usd: null, tokens: null, unpricedTokens: null, unmeteredTurns: 0 }, computeSeconds: 0, turns: 0 });
      const before = await spendSummary(pg.db, { from: new Date(startedAt.getTime() - 2 * HOUR), to: new Date(startedAt.getTime() - HOUR) });
      expect(before).toMatchObject({ total: { turns: 0, computeSeconds: 0 }, byHarness: [], byModel: [], byRepo: [] });
    });

    test("a period that ends now cuts the idle tail at now", async () => {
      const now = new Date();
      const summary = await spendSummary(pg.db, { from: new Date(startedAt.getTime() - HOUR), to: new Date(now.getTime() + HOUR) }, now);
      expect(summary.total.computeSeconds).toBeLessThan(3 * 60);
    });
  });
});
