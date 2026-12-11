import { describe, expect, test } from "bun:test";
import { TurnId } from "@factory/core";
import { bundlePaths, DRIVER_PROTOCOL, FOLLOW_EXIT, rootOfBundle, secretValuesOf, TurnInput } from "./protocol";

const turn = TurnId.parse("turn_protocol");
const base = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null };
const TOKEN = `sk-ant-oat01-${"Tk_9-".repeat(16)}`;

describe("protocol", () => {
  test("follow's exit codes never collide with a shell's own (1, 2, 126, 127, 137) or with each other", () => {
    const codes = Object.values(FOLLOW_EXIT);
    for (const shell of [1, 2, 126, 127, 137]) expect(codes).not.toContain(shell as never);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test("the driver finds the root the host installed it under", () => {
    expect(rootOfBundle(bundlePaths("/opt/factory", "abc123def456").driver)).toBe("/opt/factory");
  });
});

describe("a turn's credential", () => {
  test("a Claude turn takes a setup token, and the token is a secret to redact", () => {
    const input = TurnInput.parse({ ...base, harness: "claude", auth: { kind: "oauth_token", value: TOKEN } });
    expect(input.auth).toEqual({ kind: "oauth_token", value: TOKEN });
    expect(secretValuesOf(input)).toEqual([TOKEN]);
  });

  test("a token of the wrong shape is refused before it reaches the sandbox", () => {
    for (const value of ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "sk-ant-oat01-short", `${TOKEN} `]) expect(TurnInput.safeParse({ ...base, harness: "claude", auth: { kind: "oauth_token", value } }).success, value).toBe(false);
  });

  test("a harness other than Claude refuses a setup token", () => {
    for (const harness of ["codex", "cursor", "grok"]) {
      const parsed = TurnInput.safeParse({ ...base, harness, auth: { kind: "oauth_token", value: TOKEN } });
      expect(parsed.success, harness).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(["auth", "kind"]);
    }
  });
});
