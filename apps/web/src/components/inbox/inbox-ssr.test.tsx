import { ActorId, type BoardCard, INBOX_FAILED_MAX_AGE_MS, JobId, NO_JOB_SPEND, RepoFullName } from "@factory/core";
import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { BoardProvider } from "../../live/board-provider";
import { InboxLink } from "./inbox-link";
import { InboxList } from "./inbox-list";

const READ_AT = new Date("2026-11-30T12:00:00Z").getTime();
const DAY = 24 * 3_600_000;

const failedAgo = (n: number, age: number): BoardCard => ({
  id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${n}`),
  key: `d-job${n}`,
  title: `Failed ${n}`,
  harness: "claude",
  repo: RepoFullName.parse("acme/web"),
  stage: "failed",
  stageAt: new Date(READ_AT - age),
  stageCause: "stop",
  stageEventId: `stop:job${n}#1`,
  dismissedItem: null,
  driver: null,
  attempt: 1,
  spend: NO_JOB_SPEND,
  pr: null,
  live: null,
  attention: null,
  ci: null,
  evidence: null,
  acts: { stage: "failed", attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
});

test("the server HTML counts and lists failed items by the board's read time, so an aged-out one never shows before the client clock starts", () => {
  const cards = [failedAgo(1, 8 * DAY), failedAgo(2, 6 * DAY)];
  expect(INBOX_FAILED_MAX_AGE_MS).toBe(7 * DAY);
  const html = renderToString(
    <BoardProvider initial={cards} readAt={READ_AT}>
      <MeProvider me={{ actor: ActorId.parse("user:me"), role: "owner" }}>
        <ActorNamesProvider names={{}}>
          <InboxLink />
          <InboxList />
        </ActorNamesProvider>
      </MeProvider>
    </BoardProvider>,
  );
  expect(html, "the badge counts the six-day-old failure only").toContain('data-inbox-badge="1"');
  expect(html).toContain("Failed 2");
  expect(html, "the eight-day-old failure is not listed").not.toContain("Failed 1");
});
