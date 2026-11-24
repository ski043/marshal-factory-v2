import { type AttemptNumber, attemptBranch, factoryEventId, type JobId, RepoFullName, type SandboxId, type Stage, type TurnId } from "@factory/core";
import { clip, type PrFailure, prFailed, prOpened, prRequested, sandboxAttached, TITLE_MAX, turnRequested, workspacePrepared } from "@factory/events";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./pool";
import { readStream, streamHead } from "./read";
import { events, jobs } from "./schema";
import { moveStage } from "./stage";
import { insertEvents, type NewEvent, VersionConflict } from "./store";
import { attemptStream, turnStream } from "./streams";
import { turnHome } from "./turns";

/** Phase 1 opens every PR against main. */
export const BASE_BRANCH = "main";
const TITLE_LIMIT = 256;
const BODY_LIMIT = 60_000;

export type PrSettled = { kind: "opened"; number: number; url: string; headSha: string } | { kind: "failed"; reason: PrFailure };

/** Everything openPr pushes comes from rows the factory wrote; the agent's request supplies only the title and body. */
export interface PrHandoff {
  job: JobId;
  attempt: AttemptNumber;
  turn: TurnId;
  repo: RepoFullName;
  base: { branch: string; sha: string };
  head: { branch: string };
  sandboxId: SandboxId;
  mode: "scratch" | "clone";
  title: string;
  body: string;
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
      case prOpened.type: {
        const opened = prOpened.payload.parse(fact.payload);
        ownedHeads.push(opened.head_sha);
        if (opened.turn_id === input.turn) settled = { kind: "opened", number: opened.number, url: opened.url, headSha: opened.head_sha };
        break;
      }
      case prFailed.type: {
        const failed = prFailed.payload.parse(fact.payload);
        if (failed.turn_id === input.turn) settled = { kind: "failed", reason: failed.reason };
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
    title: clip(request?.title ?? job.title, TITLE_LIMIT),
    body: clip(request?.body ?? `Opened by Marshal Factory for ${job.key}, turn ${n}.`, BODY_LIMIT),
    ownedHeads,
    settled,
  };
}

async function requestAt(db: Db, turn: TurnId, seq: number) {
  const [row] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.streamVersion, seq), eq(events.type, prRequested.type)));
  if (!row) throw new Error(`turn ${turn} has no pr.requested at seq ${seq}`);
  return prRequested.payload.parse(row.payload);
}

export type PrResult = { kind: "opened"; number: number; url: string; headSha: string } | { kind: "empty" } | { kind: "failed"; reason: PrFailure; detail: string };

/** The single writer of pr.opened and pr.failed. A PR moves the job to pr; anything else leaves it waiting for the operator. */
export async function recordPrResult(db: Db, h: PrHandoff, result: PrResult): Promise<void> {
  const stream = attemptStream(h.job, h.attempt);
  const turn_id = h.turn;
  const fact: NewEvent | null =
    result.kind === "opened"
      ? { type: prOpened, source: "workflows", payload: { turn_id, number: result.number, url: result.url, head_sha: result.headSha }, idempotencyKey: `pr-opened:${turn_id}` }
      : result.kind === "failed"
        ? { type: prFailed, source: "workflows", payload: { turn_id, reason: result.reason, detail: clip(result.detail, TITLE_MAX) }, idempotencyKey: `pr-failed:${turn_id}` }
        : null;
  const stage: Stage = result.kind === "opened" ? "pr" : "waiting";
  for (let tries = 1; ; tries++) {
    try {
      return await db.transaction(async (tx) => {
        const [row] = fact ? await insertEvents(tx, stream, [fact], { expectedVersion: await streamHead(tx, stream) }) : [];
        const [job] = await tx.select({ stage: jobs.stage, now: sql<Date>`now()` }).from(jobs).where(eq(jobs.id, h.job));
        if (!job) throw new Error(`job ${h.job} has no row`);
        if (job.stage === stage) return;
        await moveStage(tx, h.job, { stage, at: row?.createdAt ?? new Date(job.now), eventId: factoryEventId("inferred", stage, h.turn), branch: h.head.branch });
      });
    } catch (error) {
      if (!(error instanceof VersionConflict) || tries >= 3) throw error;
    }
  }
}
