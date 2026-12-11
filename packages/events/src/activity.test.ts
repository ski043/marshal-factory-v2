import { describe, expect, test } from "bun:test";
import { type JobId, mergeIdOf } from "@factory/core";
import { activityOf, HUMAN_TYPES, type LoggedFact } from "./activity";
import { FACTORY_SPECS, type StoredEvent } from "./registry";

const JOB = "dashboard:j1" as JobId;
let seq = 0;
const fact = (event: StoredEvent, source = "web"): LoggedFact => ({ key: String(++seq), at: new Date(Date.UTC(2026, 10, 30, 12, 0, seq)).toISOString(), source, event });
const control = (over: Partial<Extract<StoredEvent, { type: "control.requested" }>["payload"]>): StoredEvent => ({
  type: "control.requested",
  payload: { control_id: "c_1" as never, kind: "stop", text: null, reason: "owner", by: "user:u1", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a11", ...over },
});

describe("activityOf", () => {
  test("a pr_closed or recipe_landed stop by factory is not activity", () => {
    expect(activityOf([fact(control({ reason: "pr_closed", by: "factory", request_id: null }), "factory")])).toEqual([]);
    expect(activityOf([fact(control({ reason: "recipe_landed", by: "factory" }), "workflows")])).toEqual([]);
    expect(activityOf([fact(control({}))]).map((a) => [a.actor, a.action])).toEqual([["user:u1", "stopped"]]);
  });

  test("job.claimed's actor is the event's source", () => {
    const claimed: StoredEvent = { type: "job.claimed", payload: { key: "d-abc", title: "Fix the footer", repo: "acme/web" as never, harness: "claude", model: null } };
    expect(activityOf([fact(claimed, "octocat")])).toEqual([
      { key: expect.any(String), at: expect.any(String), actor: "octocat", action: "filed", attempt: 1 as never, detail: "Fix the footer" },
    ]);
  });

  test("each human fact names its actor, its attempt when the fact carries one, and keeps a legacy login as written", () => {
    const rows = activityOf([
      fact(control({ kind: "steer", text: "use the blue button", by: "octocat" })),
      fact(control({ kind: "interrupt", attempt: 2 as never })),
      fact({ type: "answer.recorded", payload: { question_id: "q_1" as never, option: 1, text: "", by: "user:u2", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a12" } }),
      fact({ type: "merge.approved", payload: { attempt: 1 as never, head_sha: "a".repeat(40), by: "user:u1", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a13" } }),
      fact({ type: "revert.retry_requested", payload: { merge_id: mergeIdOf(JOB, 3 as never), by: "user:u1", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a14" } }),
      fact({ type: "turn.requested", payload: {} as never }),
    ]);
    expect(rows.map(({ actor, action, attempt, detail }) => ({ actor, action, attempt: attempt as number | null, detail }))).toEqual([
      { actor: "octocat", action: "steered", attempt: 1, detail: "use the blue button" },
      { actor: "user:u1", action: "interrupted", attempt: 2, detail: "" },
      { actor: "user:u2", action: "answered", attempt: null, detail: "Option 2" },
      { actor: "user:u1", action: "approved_merge", attempt: 1, detail: "at aaaaaaa" },
      { actor: "user:u1", action: "retried_revert", attempt: 3, detail: "" },
    ]);
  });

  test("a seat's facts name who invited, who joined by GitHub login, and whether a removal revoked an invite", () => {
    const request_id = "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a16";
    const rows = activityOf([
      fact({ type: "member.invited", payload: { login: "hubot", token_hash: "a".repeat(64), expires_at: "2026-12-08T00:00:00Z", by: "user:u1" as never, request_id } }),
      fact({ type: "member.joined", payload: { login: "hubot", github_id: "480938", github_login: "Hubot" } }),
      fact({ type: "member.removed", payload: { login: "hubot", by: "user:u1" as never, request_id, was: "member" } }),
      fact({ type: "member.removed", payload: { login: "mona", by: "user:u1" as never, request_id, was: "invited" } }),
    ]);
    expect(rows.map(({ actor, action, attempt }) => [actor, action, attempt])).toEqual([
      ["user:u1", "invited", null],
      ["Hubot", "joined", null],
      ["user:u1", "removed", null],
      ["user:u1", "revoked_invite", null],
    ]);
  });

  test("a detail is display-sanitized, so a bidi override in a command or a steer reads as a marker", () => {
    const rows = activityOf([
      fact({ type: "command.requested", payload: { id: `cmd_${"a".repeat(24)}` as never, text: "rm -rf build ‮# gnp", by: "user:u1", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a15" } }),
      fact(control({ kind: "steer", text: "use the ​blue button" })),
    ]);
    expect(rows.map((row) => row.detail)).toEqual(["rm -rf build ⟦U+202E⟧# gnp", "use the ⟦U+200B⟧blue button"]);
  });

  test("every human type is a registered job or attempt fact", () => {
    const types = new Set<string>(FACTORY_SPECS.map((spec) => spec.type));
    for (const type of HUMAN_TYPES) expect(types.has(type)).toBe(true);
  });

  test("a forced take over reads took_over, and a forced hand back reads forced_hand_back", () => {
    const changed = (how: "take_over" | "hand_back" | "force", driver: string | null): StoredEvent => ({
      type: "driver.changed",
      payload: { attempt: 1 as never, how, driver, previous: "user:u2", note: null, by: "user:u1", request_id: "6f1c1c7e-1b9a-4d0e-9d5e-2f0c4f3e9a15" },
    });
    expect(activityOf([fact(changed("take_over", "user:u1")), fact(changed("force", "user:u1")), fact(changed("hand_back", null)), fact(changed("force", null))]).map((a) => a.action)).toEqual([
      "took_over",
      "took_over",
      "handed_back",
      "forced_hand_back",
    ]);
  });
});
