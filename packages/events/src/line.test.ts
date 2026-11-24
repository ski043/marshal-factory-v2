import { describe, expect, test } from "bun:test";
import { clip } from "./limits";
import type { AgentEvent } from "./registry";
import { encodeLine, LineProtocolError, MAX_LINE_BYTES, parseLine } from "./line";

const AT = new Date("2026-11-24T10:02:11.120Z");
const hostile = `grüße ✓ nul\u0000 del\u007f sep  lone\ud800 pair😀 "quote" \\back`;
const message: AgentEvent = { type: "agent.message", payload: { message_id: "m1", part: 0, role: "assistant", text: hostile } };

const codeOf = (raw: string) => {
  try {
    parseLine(raw);
  } catch (error) {
    if (error instanceof LineProtocolError) return error.code;
    throw error;
  }
  return "parsed";
};

describe("encodeLine", () => {
  test("escapes everything outside printable ASCII, so length is the byte count", () => {
    const line = encodeLine(7, AT, message);
    expect(/^[\x20-\x7e]*$/.test(line)).toBe(true);
    expect(new TextEncoder().encode(line).length).toBe(line.length);
    expect(line.startsWith('{"v":1,"seq":7,"at":"2026-11-24T10:02:11.120Z","type":"agent.message","p":{')).toBe(true);
  });

  test("parseLine reads back what was encoded, with NUL and a lone surrogate as U+FFFD, which jsonb can store", () => {
    const stored = hostile.replace("\u0000", "\ufffd").replace("\ud800", "\ufffd");
    expect(parseLine(encodeLine(7, AT, message))).toEqual({ kind: "event", seq: 7, event: { ...message, payload: { ...message.payload, text: stored } } });
  });

  test("a NUL or a lone surrogate in a rejected line's type or keys is replaced too, so its line.rejected can be stored", () => {
    const unknown = parseLine('{"v":1,"seq":3,"at":"2026-11-24T10:02:11.120Z","type":"x\\u0000","p":{}}');
    const badKey = parseLine('{"v":1,"seq":4,"at":"2026-11-24T10:02:11.120Z","type":"agent.usage","p":{"k\\udc00":1}}');
    expect(unknown).toMatchObject({ kind: "rejected", type: "x\ufffd" });
    expect(badKey).toMatchObject({ kind: "rejected", reason: "bad_payload", detail: expect.stringContaining("k\ufffd") });
  });

  test("refuses an event that breaks its spec", () => {
    const bad = { type: "agent.message", payload: { message_id: "m1", part: -1, role: "assistant", text: "" } } as AgentEvent;
    expect(() => encodeLine(1, AT, bad)).toThrow(LineProtocolError);
  });
});

describe("parseLine envelope", () => {
  const line = encodeLine(3, AT, { type: "stage.reported", payload: { stage: "implementing", summary: "Adding the formatter" } });

  test("every proper prefix of a valid line is a protocol error, never an event", () => {
    for (let n = 0; n < line.length; n++) expect(codeOf(line.slice(0, n))).not.toBe("parsed");
    expect(codeOf(line)).toBe("parsed");
  });

  test.each([
    ["a raw byte >= 0x80", "non_ascii", line.replace("Adding", "Addüng")],
    ["a raw newline", "non_ascii", line.replace("Adding", "Add\ning")],
    ["v 2", "version", line.replace('"v":1', '"v":2')],
    ["seq 0", "bad_envelope", line.replace('"seq":3', '"seq":0')],
    ["no p", "bad_envelope", '{"v":1,"seq":3,"at":"2026-11-24T10:02:11.120Z","type":"stage.reported"}'],
    ["p an array", "bad_envelope", '{"v":1,"seq":3,"at":"2026-11-24T10:02:11.120Z","type":"stage.reported","p":[]}'],
    ["not JSON", "bad_json", "hello"],
    ["oversize", "oversize", `{"v":1,"seq":3,"at":"2026-11-24T10:02:11.120Z","type":"x","p":{"a":"${"a".repeat(MAX_LINE_BYTES)}"}}`],
  ])("%s throws %s", (_name, code, raw) => {
    expect(codeOf(raw)).toBe(code);
  });
});

describe("parseLine payload", () => {
  test("an unknown type is rejected, not thrown, so a newer driver doesn't wedge the turn", () => {
    expect(parseLine('{"v":1,"seq":9,"at":"2026-11-24T10:02:11.120Z","type":"agent.hologram","p":{}}')).toEqual({
      kind: "rejected",
      seq: 9,
      type: "agent.hologram",
      reason: "unknown_type",
      detail: "agent.hologram is not a line event",
    });
  });

  test("a factory event named in a line is rejected: a line can't forge job.stage_changed", () => {
    const forged = '{"v":1,"seq":4,"at":"2026-11-24T10:02:11.120Z","type":"job.stage_changed","p":{"from":"queued","to":"merged","cause":"merged","move_id":"x","at":"2026-11-24T10:02:11.120Z"}}';
    expect(parseLine(forged)).toMatchObject({ kind: "rejected", seq: 4, reason: "unknown_type" });
  });

  test("a waiting report without its question is a bad payload", () => {
    const parsed = parseLine('{"v":1,"seq":5,"at":"2026-11-24T10:02:11.120Z","type":"stage.reported","p":{"stage":"waiting","summary":"stuck"}}');
    expect(parsed).toMatchObject({ kind: "rejected", seq: 5, type: "stage.reported", reason: "bad_payload" });
  });
});

describe("clip", () => {
  test("never ends on half of a surrogate pair", () => {
    expect(clip(`abc😀def`, 5)).toBe("abc…");
    expect(clip(`abcd😀ef`, 6)).toBe("abcd…");
  });
});
