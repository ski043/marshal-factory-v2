import { type AttemptNumber, attemptBranch, factoryEventId, type JobId, PR_BODY_MAX, PR_TITLE_MAX, RepoFullName, type SandboxId, type Stage, type TurnId } from "@factory/core";
import { clip, type PrFailure, prFailed, prOpened, prPushing, prRequested, sandboxAttached, type StoredPrFailure, TITLE_MAX, turnRequested, workspacePrepared } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./pool";
import { readStream, streamHead } from "./read";
import { events, jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { attemptStream, turnStream } from "./streams";
import { turnHome } from "./turns";

export const BASE_BRANCH = "main";

export type PrSettled = { kind: "opened"; number: number; url: string; headSha: string };

export interface PrHandoff {
  job: JobId;
  attempt: AttemptNumber;
  turn: TurnId;
  repo: RepoFullName;
  base: { branch: string; sha: string };
  head: { branch: string };
  sandboxId: SandboxId;
  mode: "scratch" | "clone";
  text: { title: string; body: string };
  ownedHeads: string[];
  settled: PrSettled | null;
}

export async function loadPrHandoff(db: Db, input: { job: JobId; attempt: AttemptNumber; turn: TurnId; requestSeq: number | null }): Promise<PrHandoff> {
  const home = await turnHome(db, input.turn);
  if (home.job !== input.job || home.attempt !== input.attempt) throw new Error(`turn ${input.turn} belongs to ${home.job}#${home.attempt}, not ${input.job}#${input.attempt}`);
  const [job] = await db.select({ key: jobs.key, title: jobs.title, repo: jobs.repo }).from(jobs).where(eq(jobs.id, input.job));
  if (!job) throw new Error(`job ${input.job} has no row`);

  let sandboxId: SandboxId | null = null;
  let workspace: { sha: string; mode: "scratch" | "clone" } | null = null;
  let n: number | null = null;
  let settled: PrSettled | null = null;
  const ownedHeads: string[] = [];
  for (const fact of await readStream(db, attemptStream(input.job, input.attempt), 0, 10_000)) {
    switch (fact.type) {
      case sandboxAttached.type:
        sandboxId = sandboxAttached.payload.parse(fact.payload).sandbox_id;
        break;
      case workspacePrepared.type: {
        const { base_sha, mode } = workspacePrepared.payload.parse(fact.payload);
        workspace = { sha: base_sha, mode };
        break;
      }
      case turnRequested.type: {
        const requested = turnRequested.payload.parse(fact.payload);
        if (requested.turn_id === input.turn) n = requested.n;
        break;
      }
      case prPushing.type:
        ownedHeads.push(prPushing.payload.parse(fact.payload).head_sha);
        break;
      case prOpened.type: {
        const opened = prOpened.payload.parse(fact.payload);
        ownedHeads.push(opened.head_sha);
        if (opened.turn_id === input.turn) settled = { kind: "opened", number: opened.number, url: opened.url, headSha: opened.head_sha };
        break;
      }
    }
  }
  if (!sandboxId || !workspace || n === null) throw new Error(`turn ${input.turn} has no sandbox, workspace or request to open a PR from`);

  const request = input.requestSeq === null ? null : await requestAt(db, input.turn, input.requestSeq);
  return {
    job: input.job,
    attempt: input.attempt,
    turn: input.turn,
    repo: RepoFullName.parse(job.repo),
    base: { branch: BASE_BRANCH, sha: workspace.sha },
    head: { branch: attemptBranch(job.key, input.attempt) },
    sandboxId,
    mode: workspace.mode,
    text: {
      title: clip(oneLine(request?.title ?? "") || oneLine(job.title), PR_TITLE_MAX),
      body: clip(request?.body.trim() || `Opened by Marshal Factory for ${job.key}, turn ${n}.`, PR_BODY_MAX),
    },
    ownedHeads,
    settled,
  };
}

const oneLine = (text: string) => text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();

async function requestAt(db: Db, turn: TurnId, seq: number) {
  const [row] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.streamVersion, seq), eq(events.type, prRequested.type)));
  if (!row) throw new Error(`turn ${turn} has no pr.requested at seq ${seq}`);
  return prRequested.payload.parse(row.payload);
}

export type PrRecorded = { kind: "opened" } | { kind: "failed"; reason: StoredPrFailure };

/** The result the turn's latest openPr run recorded, or null when no run recorded one. */
export async function latestPrResult(db: Db, turn: TurnId): Promise<PrRecorded | null> {
  const { job, attempt } = await turnHome(db, turn);
  let latest: PrRecorded | null = null;
  for (const fact of await readStream(db, attemptStream(job, attempt), 0, 10_000)) {
    if (fact.type === prOpened.type && prOpened.payload.parse(fact.payload).turn_id === turn) latest = { kind: "opened" };
    if (fact.type !== prFailed.type) continue;
    const failed = prFailed.payload.parse(fact.payload);
    if (failed.turn_id === turn) latest = { kind: "failed", reason: failed.reason };
  }
  return latest;
}

export type PrResult = { kind: "opened"; number: number; url: string; headSha: string } | { kind: "empty" } | { kind: "failed"; reason: PrFailure; detail: string };

export async function recordPrHead(db: Db, h: PrHandoff, headSha: string): Promise<void> {
  const stream = attemptStream(h.job, h.attempt);
  const fact: NewEvent = { type: prPushing, source: "workflows", payload: { turn_id: h.turn, head_sha: headSha }, idempotencyKey: `pr-pushing:${h.turn}:${headSha}` };
  for (let tries = 1; ; tries++) {
    try {
      await db.transaction(async (tx) => {
        await insertEvents(tx, stream, [fact], { expectedVersion: await streamHead(tx, stream) });
      });
      return;
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}

/** `run` is the openPr run that settled, so each Retry PR run records its own failure; null when no run started. */
export async function recordPrResult(db: Db, h: PrHandoff, result: PrResult, run: string | null): Promise<void> {
  const stream = attemptStream(h.job, h.attempt);
  const turn_id = h.turn;
  const settled = result.kind === "empty" ? { kind: "failed" as const, reason: "no_changes" as const, detail: `the turn changed no files against ${h.base.sha.slice(0, 12)}` } : result;
  const fact: NewEvent =
    settled.kind === "opened"
      ? { type: prOpened, source: "workflows", payload: { turn_id, number: settled.number, url: settled.url, head_sha: settled.headSha }, idempotencyKey: `pr-opened:${turn_id}` }
      : {
          type: prFailed,
          source: "workflows",
          payload: { turn_id, reason: settled.reason, detail: clip(settled.detail, TITLE_MAX) },
          idempotencyKey: run === null ? `pr-failed:${turn_id}:${settled.reason}` : `pr-failed:${turn_id}:${run}:${settled.reason}`,
        };
  const stage: Stage = result.kind === "opened" ? "pr" : "waiting";
  for (let tries = 1; ; tries++) {
    try {
      return await db.transaction(async (tx) => {
        const [row] = await insertEvents(tx, stream, [fact], { expectedVersion: await streamHead(tx, stream) });
        const [job] = await tx.select({ stage: jobs.stage, now: sql<Date>`now()` }).from(jobs).where(eq(jobs.id, h.job));
        if (!job) throw new Error(`job ${h.job} has no row`);
        if (job.stage === stage) return;
        await moveStage(tx, h.job, { stage, at: row?.createdAt ?? new Date(job.now), eventId: factoryEventId("pr_result", stage, h.turn), branch: h.head.branch });
      });
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}
