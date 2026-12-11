import { ActorId, AttemptNumber, type BoardCard, JobId, NO_JOB_SPEND, RepoFullName, SandboxId, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { JobLive } from "../app/(dashboard)/jobs/[id]/job-live";
import { BoardProvider } from "../live/board-provider";
import { EMPTY_VIEW, foldFeed } from "../live/timeline";
import { Board } from "./board/board";

const READ_AT = new Date("2026-11-30T12:00:00Z").getTime();
const MIN = 60_000;
const TURN = TurnId.parse("turn_a");
const ME = { actor: ActorId.parse("user:me"), role: "owner" as const };

const card: BoardCard = {
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000001"),
  key: "d-job1",
  title: "Running job",
  harness: "claude",
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date(READ_AT - 20 * MIN),
  stageCause: null,
  stageEventId: null,
  dismissedItem: null,
  driver: null,
  attempt: 1,
  spend: { ...NO_JOB_SPEND, awake: [{ from: READ_AT - 20 * MIN, to: null }] },
  pr: null,
  live: null,
  attention: null,
  ci: null,
  evidence: null,
  acts: { stage: "implementing", attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: true, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "attached" },
};

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"], ms: number): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(READ_AT + ms).toISOString(), stream, attempt: stream === "attempt" ? 1 : null, turn: stream === "job" ? null : TURN, streamVersion: seq, source: "web", event };
};

test("the server HTML of the board prices a running job's compute at the board's read time", () => {
  const html = renderToString(
    <BoardProvider initial={[card]} readAt={READ_AT}>
      <MeProvider me={ME}>
        <ActorNamesProvider names={{}}>
          <Board />
        </ActorNamesProvider>
      </MeProvider>
    </BoardProvider>,
  );
  expect(html, "20 minutes awake at $0.158 an hour").toContain("~$0.05 compute");
});

test("the server HTML of the job page prices compute at the server's render time", () => {
  const view = foldFeed(EMPTY_VIEW, [
    at({ type: "job.claimed", payload: { key: "d-job1", title: "Running job", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null } }, "job", -30 * MIN),
    at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Running job", model: null } }, "attempt", -30 * MIN),
    at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: SandboxId.parse("sbx-a"), deadline: new Date(READ_AT + 60 * MIN).toISOString() } }, "attempt", -20 * MIN),
  ]);
  const html = renderToString(
    <MeProvider me={ME}>
      <ActorNamesProvider names={{}}>
        <JobLive job={card.id} initial={view} initialTab="timeline" readAt={READ_AT} />
      </ActorNamesProvider>
    </MeProvider>,
  );
  expect(html).toContain("~$0.05 compute");
});

test("the server HTML of the Attempts list leaves an earlier attempt's kept-until date for the browser to format", () => {
  const keptUntil = new Date(READ_AT + 3 * 24 * 60 * MIN);
  const view = foldFeed(EMPTY_VIEW, [
    at({ type: "job.claimed", payload: { key: "d-job1", title: "Running job", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null } }, "job", -30 * MIN),
    at({ type: "attempt.started", payload: { retry: {
      of: AttemptNumber.parse(1), by: "user:me", request_id: crypto.randomUUID(), note: null,
      failure: { cause: "stop", outcome: "cancelled", at: new Date(READ_AT - 10 * MIN).toISOString() },
      pr: null, spendUsd: 0, keepSandboxUntil: keptUntil.toISOString(),
    } } }, "attempt", -5 * MIN),
  ]);
  const html = renderToString(
    <MeProvider me={ME}>
      <ActorNamesProvider names={{}}>
        <JobLive job={card.id} initial={view} initialTab="timeline" readAt={READ_AT} />
      </ActorNamesProvider>
    </MeProvider>,
  );
  expect(html, "an empty time element carrying only the instant").toMatch(new RegExp(`Sandbox kept until (<!-- -->)?<time dateTime="${keptUntil.toISOString()}"></time>`));
});
