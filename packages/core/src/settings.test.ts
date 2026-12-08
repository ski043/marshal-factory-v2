import { describe, expect, test } from "bun:test";
import { chooseHarness, DEFAULT_JOB_HARNESS } from "./harness";
import { DEFAULT_SETTINGS, describeSettingsChanges, settingsChanges, WorkspaceSettings } from "./settings";

describe("chooseHarness", () => {
  test("the first named layer wins with its own model, and no layer means the factory default", () => {
    const repo = { harness: "codex", model: "gpt-6.2-sol" } as const;
    const workspace = { harness: "grok", model: null } as const;
    expect(chooseHarness([null, repo, workspace])).toEqual(repo);
    expect(chooseHarness([null, null, workspace])).toEqual(workspace);
    expect(chooseHarness([null, null, null])).toEqual(DEFAULT_JOB_HARNESS);
    expect(chooseHarness([])).toEqual(DEFAULT_JOB_HARNESS);
  });
});

describe("workspace settings", () => {
  test("the defaults are Claude Code with its own default model and three running jobs", () => {
    expect(DEFAULT_SETTINGS).toEqual({ defaultHarness: "claude", defaultModel: null, maxRunning: 3 });
  });

  test("a model the harness does not offer and a cap below one or above the limit are refused", () => {
    expect(WorkspaceSettings.safeParse({ defaultHarness: "codex", defaultModel: "gpt-6.2-sol", maxRunning: 5 }).success).toBe(true);
    const messages = (input: unknown) => WorkspaceSettings.safeParse(input).error?.issues.map((i) => i.message);
    expect(messages({ defaultHarness: "codex", defaultModel: "grok-4.6", maxRunning: 3 })).toEqual(["That harness does not offer this model. Pick one from the list."]);
    expect(messages({ defaultHarness: "claude", defaultModel: null, maxRunning: 0 })).toEqual(["At least one job must be able to run."]);
    expect(messages({ defaultHarness: "claude", defaultModel: null, maxRunning: 2.5 })).toEqual(["Enter a whole number of jobs."]);
    expect(messages({ defaultHarness: "claude", defaultModel: null, maxRunning: 51 })).toEqual(["At most 50 jobs can run at once."]);
  });

  test("settingsChanges names only the settings that differ, as from and to", () => {
    expect(settingsChanges(DEFAULT_SETTINGS, DEFAULT_SETTINGS)).toEqual({});
    const next = { defaultHarness: "codex", defaultModel: "gpt-6.2-sol", maxRunning: 3 } as const;
    expect(settingsChanges(DEFAULT_SETTINGS, next)).toEqual({ default_harness: { from: "claude", to: "codex" }, default_model: { from: null, to: "gpt-6.2-sol" } });
    expect(describeSettingsChanges(settingsChanges(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, maxRunning: 1 }))).toBe("Max running jobs: 3 → 1");
    expect(describeSettingsChanges(settingsChanges(DEFAULT_SETTINGS, next))).toBe("Default harness: Claude Code → Codex; Default model: Harness default → GPT-6.2 Sol");
  });
});
