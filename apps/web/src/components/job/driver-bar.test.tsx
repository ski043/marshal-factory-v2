import { type Actor, ActorId, AttemptNumber, RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { EMPTY_VIEW, foldFeed, type JobView } from "../../live/timeline";
import { JobControls } from "@/app/(dashboard)/jobs/[id]/controls";
import { commandsNotice, DriverBar } from "./driver-bar";

const ME = ActorId.parse("user:me");
const OTHER = ActorId.parse("user:other");
const TURN = TurnId.parse("turn_a");

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"] = "job"): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(1_700_000_000_000 + seq * 1000).toISOString(), stream, attempt: stream === "attempt" || stream === "command" ? 1 : null, turn: stream === "job" ? null : TURN, streamVersion: seq, source: "web", event };
};
const started = (): FeedEvent[] => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null } }),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt", model: null } }, "attempt"),
  at({ type: "job.stage_changed", payload: { from: "queued", to: "implementing", cause: "report", move_id: "m:1", at: new Date().toISOString() } }),
];
const held = (by: ActorId): FeedEvent => at({ type: "driver.changed", payload: { attempt: AttemptNumber.parse(1), how: "take_over", driver: by, previous: null, note: null, by, request_id: crypto.randomUUID() } });

const render = (view: JobView, me: Actor = { actor: ME, role: "owner" }) =>
  renderToStaticMarkup(
    <MeProvider me={me}>
      <ActorNamesProvider names={{ [ME]: "octocat", [OTHER]: "hubot" }}>
        <DriverBar job="dashboard:abc" view={view} />
      </ActorNamesProvider>
    </MeProvider>,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&rsquo;/g, "'");

describe("the driver bar", () => {
  test("a job nobody holds offers Take over, and one with no turn yet shows the refusal's reason on a disabled button", () => {
    const free = render(foldFeed(EMPTY_VIEW, started()));
    expect(free).toContain(">Take over</button>");
    expect(free).not.toContain(" disabled=\"\"");
    const unstarted = render(foldFeed(EMPTY_VIEW, started().slice(0, 1)));
    expect(unstarted).toMatch(/<button[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*Take over<\/button>/);
    expect(text(unstarted)).toContain("The attempt has no turn yet.");
  });

  test("my hold says so with the contract's banner and offers Hand back", () => {
    const html = render(foldFeed(EMPTY_VIEW, [...started(), held(ME)]));
    expect(text(html)).toContain("Taken over by you. The factory starts nothing on its own.");
    expect(html).toContain("Hand back");
    expect(html).not.toContain(">Take over<");
  });

  test("another person's hold names them; an owner gets a forced Take over and Hand back, a member gets neither", () => {
    const view = foldFeed(EMPTY_VIEW, [...started(), held(OTHER)]);
    const owner = render(view);
    expect(text(owner)).toContain("Taken over by hubot. The factory starts nothing on its own.");
    expect(owner).toContain("Take over");
    expect(owner).toContain("Hand back");
    const member = render(view, { actor: ME, role: "member" });
    expect(text(member)).toContain("Taken over by hubot.");
    expect(member).not.toContain("Hand back");
    expect(member).not.toContain("Take over</");
  });

  test("a terminal job has no driver bar", () => {
    const failed = foldFeed(EMPTY_VIEW, [...started(), held(ME), at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "stop:x", at: new Date().toISOString() } })]);
    expect(render(failed)).toBe("");
  });
});

describe("the hand back's command notice", () => {
  test("names the unpushed commands and what pushes them: the hand back's turn, the answer at waiting, or the live turn, and says nothing with none", () => {
    expect(commandsNotice({ stage: "pr", live: false, commandsUnpushed: 2 })).toBe("You ran 2 commands. Handing back starts a turn that pushes your changes.");
    expect(commandsNotice({ stage: "waiting", live: false, commandsUnpushed: 1 })).toBe("You ran 1 command. The answer to the open question starts the turn that pushes them.");
    expect(commandsNotice({ stage: "implementing", live: true, commandsUnpushed: 1 })).toContain("The turn under way pushes them");
    expect(commandsNotice({ stage: "pr", live: false, commandsUnpushed: 0 })).toBeNull();
  });

  test("a command whose steer turn was interrupted before it pushed: no turn is live, so the notice says the hand back starts the turn that pushes it", () => {
    expect(commandsNotice({ stage: "pr", live: false, commandsUnpushed: 1 })).toBe("You ran 1 command. Handing back starts a turn that pushes your changes.");
  });
});

describe("the job's controls while another person holds it", () => {
  test("the message box and Interrupt are disabled with the reason naming the driver, and Stop stays open", () => {
    const start = started();
    const running = at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
    const view = foldFeed(EMPTY_VIEW, [...start, running, held(OTHER)]);
    const html = renderToStaticMarkup(
      <MeProvider me={{ actor: ME, role: "owner" }}>
        <ActorNamesProvider names={{ [OTHER]: "hubot" }}>
          <JobControls job="dashboard:abc" view={view} />
        </ActorNamesProvider>
      </MeProvider>,
    );
    expect(text(html).match(/hubot has taken over this job\. Only they can do this until they hand it back\./g)).toHaveLength(2);
    expect(html).toMatch(/<textarea[^>]* disabled=""/);
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*Interrupt<\/button>/);
    expect(html).toMatch(/<button(?:(?! disabled="")[^>])*>(?:(?!<\/button>).)*Stop job<\/button>/);
  });
});
