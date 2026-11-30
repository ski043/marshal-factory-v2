import { type AgentEvent, encodeLine, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX } from "@factory/events";
import { TurnId } from "@factory/core";
import { expect, test } from "bun:test";
import { DRIVER_PROTOCOL, secretValuesOf, type TurnInput } from "../protocol";
import { Secrets } from "./secrets";

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const finished = (output: string, path = "src/a.ts"): AgentEvent => ({ type: "tool.finished", payload: { call_id: "c1", status: "completed", output, diffs: [{ path, added: 1, removed: 0 }] } });

test("tool output keeps git shas, integrity hashes and long paths, and loses token-shaped credentials", () => {
  const integrity = "sha512-zIPjFWEU4yit7NHSMFk3W8Coh05GP+S5YLMXZB+t4YF+oQMfxRS+WXWSKnUgWPMsS0BUQnEHTurAgHsgWBiHPQ==";
  const path = "packages/driver/src/bin/fixtures/a_really_long_directory_name_for_tests/file.ts";
  const anthropic = `sk-ant-api03-${"x".repeat(40)}`;
  const llm = `sft1.dHVybg.${"A".repeat(43)}`;
  const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----";
  const output = [`HEAD is now at ${SHA}`, integrity, path, anthropic, llm, `ghs_${"g".repeat(36)}`, pem, "done"].join("\n");
  const event = new Secrets({}).event(finished(output));
  expect(event).toMatchObject({ payload: { output: [`HEAD is now at ${SHA}`, integrity, path, "[redacted]", "[redacted]", "[redacted]", "[redacted]", "done"].join("\n") } });
});

test("a scrubbed field that outgrows its cap is clipped back to it, so the event still encodes", () => {
  const secret = "hunter22";
  const secrets = new Secrets({ DB_PASSWORD: secret });
  const events: AgentEvent[] = [
    finished(secret.repeat(PREVIEW_MAX / secret.length), secret.repeat(PATH_MAX / secret.length)),
    { type: "agent.message", payload: { message_id: "m1", part: 0, role: "assistant", text: secret.repeat(MESSAGE_PART_MAX / secret.length) } },
  ];
  for (const event of events) {
    const scrubbed = secrets.event(event);
    expect(JSON.stringify(scrubbed)).not.toContain(secret);
    expect(() => encodeLine(1, new Date(), scrubbed)).not.toThrow();
  }
});

test("every string of 20+ characters in a login file is scrubbed from events, and a short one is kept", () => {
  const access = `eyJhbGciOi${"a".repeat(30)}`;
  const refresh = `rt_${"r".repeat(40)}`;
  const login = JSON.stringify({ "https://auth.x.ai::b1a00492": { key: access, nested: [{ refresh }] }, auth_mode: "chatgpt", expires: 1_800_000_000 });
  const turn = TurnId.parse("turn_secrets");
  const input: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null, harness: "grok", auth: { kind: "file", text: login } };
  const event = new Secrets({}, secretValuesOf(input)).event(finished(`cat auth.json\n${access}\n${refresh}\nauth_mode=chatgpt`));
  expect(event).toMatchObject({ payload: { output: "cat auth.json\n[redacted]\n[redacted]\nauth_mode=chatgpt" } });
});

test("a login file that is not JSON is a secret as a whole", () => {
  const turn = TurnId.parse("turn_secrets");
  const text = "opaque-login-blob-0123456789";
  const input: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "p", resume: null, cwd: "/workspace/demo", model: null, harness: "codex", auth: { kind: "file", text } };
  expect(secretValuesOf(input)).toEqual([text]);
});

test("a tail cut through a secret keeps no part of it", () => {
  const secret = `sk-${"q".repeat(40)}`;
  const secrets = new Secrets({}, [secret]);
  const tail = secrets.tail(`said ${secret}${"z".repeat(1_980)}`, 2_000);
  expect(tail).not.toContain(secret.slice(20));
  expect(tail).toContain("[redacted]");
});
