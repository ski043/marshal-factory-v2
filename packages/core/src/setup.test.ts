import { describe, expect, test } from "bun:test";
import { baseSnapshotPhase, type SetupFacts, setupChecklist, setupRemaining } from "./setup";

const FRESH: SetupFacts = { gitHubApp: false, webhook: "no_secret", providerConnected: false, serverKey: false, baseSnapshot: "not_started", enabledRepo: false, anyJob: false };
const FINISHED: SetupFacts = { gitHubApp: true, webhook: "delivering", providerConnected: true, serverKey: true, baseSnapshot: "ready", enabledRepo: true, anyJob: true };

const stateOf = (facts: SetupFacts) => Object.fromEntries(setupChecklist(facts).map((step) => [step.id, step.state]));

describe("setupChecklist", () => {
  test("lists the steps in deploy order, each linking to the page that does it", () => {
    expect(setupChecklist(FRESH).map(({ id, href }) => [id, href])).toEqual([
      ["sign_in", undefined],
      ["passkey", undefined],
      ["github_app", "/setup/github-app"],
      ["install_app", "/setup/github-app"],
      ["provider", "/connect"],
      ["base_snapshot", "/"],
      ["repo", undefined],
      ["first_job", "/"],
    ]);
  });

  test("a fresh factory has only the sign-in done and the passkey coming", () => {
    expect(stateOf(FRESH)).toEqual({
      sign_in: "done",
      passkey: "coming",
      github_app: "todo",
      install_app: "todo",
      provider: "todo",
      base_snapshot: "todo",
      repo: "todo",
      first_job: "todo",
    });
    expect(setupRemaining(setupChecklist(FRESH))).toBe(6);
  });

  test("a finished factory has nothing left, and the coming passkey does not count as left", () => {
    expect(Object.values(stateOf(FINISHED)).filter((state) => state !== "done")).toEqual(["coming"]);
    expect(setupRemaining(setupChecklist(FINISHED))).toBe(0);
  });

  test("the webhook step is done only once a signed delivery arrived from the stored App", () => {
    const step = (facts: SetupFacts) => setupChecklist(facts).find((s) => s.id === "install_app");
    expect(step({ ...FRESH, webhook: "delivering" })).toMatchObject({ state: "todo", detail: "Create the GitHub App first." });
    expect(step({ ...FRESH, gitHubApp: true })).toMatchObject({ state: "todo", detail: expect.stringContaining("Configure webhook") });
    expect(step({ ...FRESH, gitHubApp: true, webhook: "secret_stored" })).toMatchObject({ state: "todo", detail: expect.stringContaining("Tick Active") });
    expect(step({ ...FRESH, gitHubApp: true, webhook: "delivering" })).toEqual({ id: "install_app", title: "Install the App and configure the webhook", href: "/setup/github-app", state: "done" });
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
