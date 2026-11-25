import { type AgentEvent, encodeLine, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX } from "@factory/events";
import { expect, test } from "bun:test";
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
