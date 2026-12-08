import { describe, expect, test } from "bun:test";
import { baseSnapshotPhase, type SetupFacts, setupChecklist, setupRemaining } from "./setup";

const FRESH: SetupFacts = { passkey: false, gitHubApp: false, webhookSecret: false, providerConnected: false, serverKey: false, baseSnapshot: "not_started", enabledRepo: false, anyJob: false, slack: "none" };
const FINISHED: SetupFacts = { passkey: true, gitHubApp: true, webhookSecret: true, providerConnected: true, serverKey: true, baseSnapshot: "ready", enabledRepo: true, anyJob: true, slack: "connected" };

const stateOf = (facts: SetupFacts) => Object.fromEntries(setupChecklist(facts).map((step) => [step.id, step.state]));

describe("setupChecklist", () => {
  test("lists the steps in deploy order, each linking to the page that does it", () => {
    expect(setupChecklist(FRESH).map(({ id, href }) => [id, href])).toEqual([
      ["sign_in", undefined],
      ["passkey", "/account"],
      ["github_app", "/setup/github-app"],
      ["install_app", "/setup/github-app"],
      ["provider", "/connect"],
      ["base_snapshot", "/"],
      ["repo", "/repos"],
      ["first_job", "/"],
      ["slack", "/setup/slack"],
    ]);
  });

  test("a fresh factory has only the sign-in done", () => {
    expect(stateOf(FRESH)).toEqual({
      sign_in: "done",
      passkey: "todo",
      github_app: "todo",
      install_app: "todo",
      provider: "todo",
      base_snapshot: "todo",
      repo: "todo",
      first_job: "todo",
      slack: "todo",
    });
    expect(setupRemaining(setupChecklist(FRESH)), "the optional Slack step is not left").toBe(7);
  });

  test("a finished factory has nothing left", () => {
    expect(Object.values(stateOf(FINISHED)).filter((state) => state !== "done")).toEqual([]);
    expect(setupRemaining(setupChecklist(FINISHED))).toBe(0);
  });

  test("slack is optional: the factory is ready without it, and the step says what is in the way", () => {
    expect(setupRemaining(setupChecklist({ ...FINISHED, slack: "none" }))).toBe(0);
    const step = (slack: SetupFacts["slack"]) => setupChecklist({ ...FINISHED, slack }).find((s) => s.id === "slack");
    expect(step("none")).toMatchObject({ state: "todo", optional: true, detail: expect.stringContaining("manifest") });
    expect(step("failed")).toMatchObject({ state: "todo", detail: expect.stringContaining("refused") });
    expect(step("connected")).toMatchObject({ state: "done" });
  });

  test("the passkey step is done once the owner has a passkey", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "passkey");
    expect(step(FRESH)).toMatchObject({ state: "todo", href: "/account", detail: expect.stringContaining("Add passkey") });
    expect(step({ ...FRESH, passkey: true })).toEqual({ id: "passkey", title: "Add a passkey", href: "/account", state: "done" });
  });

  test("the webhook step is done once the stored App has a webhook secret", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "install_app");
    expect(step({ ...FRESH, webhookSecret: true })).toMatchObject({ state: "todo", detail: "Create the GitHub App first." });
    expect(step({ ...FRESH, gitHubApp: true })).toMatchObject({ state: "todo", detail: expect.stringContaining("Configure webhook") });
    expect(step({ ...FRESH, gitHubApp: true, webhookSecret: true })).toEqual({ id: "install_app", title: "Install the App and configure the webhook", href: "/setup/github-app", state: "done" });
  });

  test.each([
    [{ providerConnected: true }, "done"],
    [{ serverKey: true }, "done"],
    [{}, "todo"],
  ] as const)("the provider step with %p is %s", (facts, state) => {
    expect(stateOf({ ...FRESH, ...facts }).provider).toBe(state);
  });

  test.each(["not_started", "building", "failed", "exhausted"] as const)("the base snapshot step is todo while %s, with a detail", (phase) => {
    const step = setupChecklist({ ...FRESH, baseSnapshot: phase }).find((s) => s.id === "base_snapshot");
    expect(step?.state).toBe("todo");
    expect(step?.detail).toBeString();
  });
});

describe("baseSnapshotPhase", () => {
  test.each([
    [null, "not_started"],
    [{ kind: "missing", failures: 0 }, "not_started"],
    [{ kind: "missing", failures: 2 }, "failed"],
    [{ kind: "exhausted", failures: 3 }, "exhausted"],
    [{ kind: "building" }, "building"],
    [{ kind: "ready" }, "ready"],
  ] as const)("%p is %s", (state, phase) => {
    expect(baseSnapshotPhase(state)).toBe(phase);
  });
});
