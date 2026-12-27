import { type Actor, ActorId, AttemptNumber, CommandId, jobActions, RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import type { CommandFormState } from "../../jobs/actions";
import { actsOf, EMPTY_VIEW, foldFeed, type JobView } from "../../live/timeline";
import { CommandBox, CommandBoxView } from "./command-box";

const ME = ActorId.parse("user:me");
const OTHER = ActorId.parse("user:other");
const TURN = TurnId.parse("turn_a");
const ONE = AttemptNumber.parse(1);
const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
const C2 = CommandId.parse(`cmd_${"b".repeat(24)}`);
const PRESSED = crypto.randomUUID();

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"] = "attempt"): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(1_700_000_000_000 + seq * 1000).toISOString(), stream, attempt: stream === "attempt" || stream === "command" ? 1 : null, turn: null, streamVersion: seq, source: "web", event };
};
const base = (holder: ActorId | null = ME): FeedEvent[] => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web"), harness: "claude", model: null, harness_from: null } }, "job"),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt", model: null } }),
  at({ type: "sandbox.attached", payload: { name: "factory-abc", sandbox_id: "sbx-1" as never, snapshot_id: "snp-1" as never } }),
  at({ type: "workspace.prepared", payload: { path: "/workspace/acme-web", base_sha: "a".repeat(40), mode: "clone" } }),
  at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 0, cost_usd: null } }),
  ...(holder ? [at({ type: "driver.changed", payload: { attempt: ONE, how: "take_over", driver: holder, previous: null, note: null, by: holder, request_id: crypto.randomUUID() } }, "job")] : []),
];
const requested = (id: CommandId, text: string, requestId: string = crypto.randomUUID()) => at({ type: "command.requested", payload: { id, text, by: ME, request_id: requestId } });
const started = (id: CommandId) => at({ type: "command.started", payload: { id, run_id: "trn-cmd" } });
const output = (id: CommandId, n: number, text: string, stream: "out" | "err" = "out") => at({ type: "command.output", payload: { id, seq: n, stream, text } }, "command");
const ended = (id: CommandId, outcome: "ok" | "exit_nonzero" | "timeout" | "lost" | "refused", exitCode: number | null, truncated = false) =>
  at({ type: "command.ended", payload: { id, outcome, exit_code: exitCode, bytes: 2048, truncated } });

const render = (view: JobView, { me = { actor: ME, role: "owner" }, state = { kind: "idle" }, typed = "" }: { me?: Actor; state?: CommandFormState; typed?: string } = {}) =>
  renderToStaticMarkup(
    <ActorNamesProvider names={{ [ME]: "octocat", [OTHER]: "hubot" }}>
      <CommandBoxView job="dashboard:abc" view={view} offer={jobActions(actsOf(view), me).runCommand} state={state} pending={false} action={() => {}} requestId={crypto.randomUUID()} text={typed} onText={() => {}} />
    </ActorNamesProvider>,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const disabledInput = (html: string) => /<textarea[^>]* disabled=""/.test(html);

describe("the Command box", () => {
  test("the driver of an idle held job may type a command", () => {
    const html = render(foldFeed(EMPTY_VIEW, base()), { typed: "bun test" });
    expect(disabledInput(html)).toBe(false);
    expect(html).toMatch(/<button(?:(?! disabled="")[^>])*>(?:(?!<\/button>).)*Run<\/button>/);
  });

  test("a job nobody holds disables the box with Take over to run commands, and another person's hold names them", () => {
    const free = render(foldFeed(EMPTY_VIEW, base(null)));
    expect(disabledInput(free)).toBe(true);
    expect(text(free)).toContain("Take over to run commands.");
    const theirs = render(foldFeed(EMPTY_VIEW, base(OTHER)));
    expect(disabledInput(theirs)).toBe(true);
    expect(text(theirs)).toContain("hubot has taken over this job. Only they can do this until they hand it back.");
  });

  test("a live turn disables the box with Interrupt it first", () => {
    const html = render(foldFeed(EMPTY_VIEW, [...base(), at({ type: "turn.requested", payload: { turn_id: TurnId.parse("turn_b"), n: 2, kind: "steer", prompt: "go on", model: null } })]));
    expect(disabledInput(html)).toBe(true);
    expect(text(html)).toContain("A turn is running. Interrupt it first.");
  });

  test("a running command shows a spinner and its text, streams its output, and holds the box without repeating the Driver strip's notice", () => {
    const html = render(foldFeed(EMPTY_VIEW, [...base(), requested(C1, "bun test"), started(C1), output(C1, 1, "bun test v1.3\n"), output(C1, 2, "error: boom\n", "err")]));
    expect(text(html)).toContain("Running");
    expect(html).toContain('role="status"');
    expect(text(html)).toContain("bun test");
    expect(text(html)).toContain("Sandbox output, untrusted");
    expect(text(html)).toContain("bun test v1.3\nerror: boom\n");
    expect(disabledInput(html)).toBe(true);
    expect(text(html)).not.toContain("A command is still running.");
  });

  test("each ended state reads as what happened: the exit code, a timeout at 120 s, a lost run, a refusal, and a cut output", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...base(),
      requested(C1, "bun test"), started(C1), output(C1, 1, "2 pass\n"), ended(C1, "ok", 0),
    ]);
    expect(text(render(view))).toContain("Exit 0");
    const fail = (outcome: "exit_nonzero" | "timeout" | "lost" | "refused", exitCode: number | null, truncated = false) =>
      text(render(foldFeed(EMPTY_VIEW, [...base(), requested(C2, "make"), started(C2), ended(C2, outcome, exitCode, truncated)])));
    expect(fail("exit_nonzero", 2)).toContain("Exit 2");
    expect(fail("timeout", 124)).toContain("Killed at 120 s");
    expect(fail("lost", null)).toContain("The run was lost. Its output so far is kept. Run it again if you need to.");
    expect(fail("refused", null)).toContain("Refused");
    expect(fail("exit_nonzero", 1, true)).toContain("Output cut at 256 KiB");
    expect(fail("exit_nonzero", 1, false)).not.toContain("Output cut");
  });

  test("earlier commands of the attempt show newest first", () => {
    const html = text(render(foldFeed(EMPTY_VIEW, [...base(), requested(C1, "ls -la"), ended(C1, "ok", 0), requested(C2, "git status"), ended(C2, "ok", 0)])));
    expect(html.indexOf("git status")).toBeGreaterThan(-1);
    expect(html.indexOf("git status")).toBeLessThan(html.indexOf("ls -la"));
  });

  test("output renders as text only: a script tag and an img onerror in the output are escaped, never markup", () => {
    const hostile = '<script>alert(1)</script><img src=x onerror="alert(2)">';
    const html = render(foldFeed(EMPTY_VIEW, [...base(), requested(C1, "cat evil.html"), started(C1), output(C1, 1, hostile), ended(C1, "ok", 0)]));
    const pre = html.match(/<pre[^>]*>(.*?)<\/pre>/)?.[1] ?? "";
    expect(pre).toBe("<span>&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;alert(2)&quot;&gt;</span>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>alert");
  });

  test("a failed job's kept sandbox takes commands from anyone with the role, with no hold", () => {
    const failed = foldFeed(EMPTY_VIEW, [...base(null), at({ type: "job.stage_changed", payload: { from: "implementing", to: "failed", cause: "stop", move_id: "stop:x", at: new Date().toISOString() } }, "job")]);
    expect(disabledInput(render(failed, { me: { actor: OTHER, role: "member" } }))).toBe(false);
    const released = foldFeed(failed, [at({ type: "sandbox.released", payload: { attempt: ONE, sandbox_id: "sbx-1" as never } }, "job")]);
    expect(text(render(released))).toContain("This attempt has no sandbox to run in.");
  });

  test("a merged job's Command tab keeps the box, disabled, with the reason", () => {
    const merged = foldFeed(EMPTY_VIEW, [...base(), at({ type: "job.stage_changed", payload: { from: "pr", to: "merged", cause: "merged", move_id: "merged:x", at: new Date().toISOString() } }, "job")]);
    const html = renderToStaticMarkup(
      <MeProvider me={{ actor: ME, role: "owner" }}>
        <ActorNamesProvider names={{ [ME]: "octocat", [OTHER]: "hubot" }}>
          <CommandBox job="dashboard:abc" view={merged} />
        </ActorNamesProvider>
      </MeProvider>,
    );
    expect(disabledInput(html)).toBe(true);
    expect(text(html)).toContain("The job is merged, so its sandbox takes no more commands.");
  });

  test("a press the feed has not shown yet keeps the box waiting, and a press refused in the same read frees it again", () => {
    const idle = foldFeed(EMPTY_VIEW, base());
    expect(disabledInput(render(idle, { state: { kind: "recorded", requestId: PRESSED } }))).toBe(true);
    const refused = foldFeed(idle, [requested(C1, "ls", PRESSED), ended(C1, "refused", null)]);
    expect(disabledInput(render(refused, { state: { kind: "recorded", requestId: PRESSED } }))).toBe(false);
    expect(disabledInput(render(refused, { state: { kind: "recorded", requestId: crypto.randomUUID() } })), "another press's command does not answer this one").toBe(true);
  });

  test("a refused action shows its message", () => {
    expect(text(render(foldFeed(EMPTY_VIEW, base()), { state: { kind: "error", message: "A turn is running. Interrupt it first." } }))).toContain("A turn is running. Interrupt it first.");
  });
});
