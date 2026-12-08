import { describe, expect, test } from "bun:test";
import { DISPLAY_LINE_MAX, sanitizeDisplay, scrubLines, scrubText } from "./sanitize";

const LLM_TOKEN = `sft1.turn_${"a".repeat(24)}.${"B".repeat(43)}`;

describe("sanitizeDisplay", () => {
  test("ANSI, OSC, bidi and zero-width are removed or marked", () => {
    expect(sanitizeDisplay("\u001b[31mred\u001b[0m \u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007 \u001b]0;title\u001b\\done")).toBe("red link done");
    expect(sanitizeDisplay("a\u0000b\u0007c\rd\u007fe\u0085f\u009b2Jg")).toBe("abcdefg");
    expect(sanitizeDisplay("keep\ttabs\nand lines")).toBe("keep\ttabs\nand lines");
    expect(sanitizeDisplay("admin‮gnp.exe")).toBe("admin⟦U+202E⟧gnp.exe");
    expect(sanitizeDisplay("a​b⁦c⁩d﻿e⁠f‏g")).toBe("a⟦U+200B⟧b⟦U+2066⟧c⟦U+2069⟧d⟦U+FEFF⟧e⟦U+2060⟧f⟦U+200F⟧g");
  });

  test("a 1 MB line is cut", () => {
    const out = sanitizeDisplay(`${"x".repeat(1_000_000)}\nshort`);
    const [first, second] = out.split("\n");
    expect(first).toBe(`${"x".repeat(DISPLAY_LINE_MAX)}…`);
    expect(second).toBe("short");
  });

  test("an unterminated OSC sequence does not hide the lines after it", () => {
    expect(sanitizeDisplay("a\u001b]0;title\nhidden\nlines")).toBe("a\nhidden\nlines");
  });

  test("a lone surrogate becomes the replacement character", () => {
    expect(sanitizeDisplay("a\uD800b")).toBe("a�b");
  });
});

describe("scrubText", () => {
  test("an sft1. token and a ghp_ token are redacted", () => {
    expect(scrubText(`token ${LLM_TOKEN} end`)).toBe("token [redacted] end");
    expect(scrubText(`clipped sft1.turn_abc`)).toBe("clipped [redacted]");
    expect(scrubText(`gh ghp_${"x".repeat(36)} and github_pat_${"y".repeat(40)} and ghs_short`)).toBe("gh [redacted] and [redacted] and [redacted]");
  });

  test("Anthropic keys, PEM blocks and secret-named assignments are redacted", () => {
    expect(scrubText(`key sk-ant-api03-${"z".repeat(40)} end`)).toBe("key [redacted] end");
    expect(scrubText("a\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\nb")).toBe("a\n[redacted]\n[redacted]\n[redacted]\n[redacted]\nb");
    expect(scrubText("x\n-----BEGIN RSA PRIVATE KEY-----\nunterminated")).toBe("x\n[redacted]\n[redacted]");
    expect(scrubText('DATABASE_URL=postgres://u:p@h/db API_TOKEN="two words" export GITHUB_SECRET=abc')).toBe("DATABASE_URL=[redacted] API_TOKEN=[redacted] export GITHUB_SECRET=[redacted]");
  });

  test("Slack and Linear tokens are redacted", () => {
    expect(scrubText(`bot xoxb-1234-5678-${"a".repeat(24)} app xapp-1-A0-${"b".repeat(20)} linear lin_api_${"c".repeat(40)}`)).toBe("bot [redacted] app [redacted] linear [redacted]");
  });

  test("scrubLines redacts a PEM block across lines and returns one line for each line it was given", () => {
    const lines = ['key = "-----BEGIN RSA PRIVATE KEY-----', "MIIEow", "", '-----END RSA PRIVATE KEY-----"', "\u001b[31mafter\u001b[0m"];
    expect(scrubLines(lines)).toEqual(['key = "[redacted]', "[redacted]", "", '[redacted]"', "after"]);
  });

  test("a zero-width or bidi character inside a token or a PEM header does not split it", () => {
    const key = `sk-ant-api03-${"z".repeat(40)}`;
    expect(scrubText(`key ${key.slice(0, 15)}​${key.slice(15)} end`)).toBe("key [redacted] end");
    expect(scrubText(`DB_PASSWORD=hun‮ter2 next`)).toBe("DB_PASSWORD=[redacted] next");
    expect(scrubText("-----BEGIN RSA PRI​VATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----")).toBe("[redacted]\n[redacted]\n[redacted]");
    expect(scrubLines([`a ${key.slice(0, 15)}⁦${key.slice(15)}`, "b​c"])).toEqual(["a [redacted]", "b⟦U+200B⟧c"]);
  });

  test("scrubLines redacts a PEM block whose BEGIN sits past the display cut", () => {
    const lines = [`${"x".repeat(DISPLAY_LINE_MAX + 500)}-----BEGIN RSA PRIVATE KEY-----`, "MIIEow", "-----END RSA PRIVATE KEY-----", "after"];
    expect(scrubLines(lines)).toEqual([`${"x".repeat(DISPLAY_LINE_MAX)}…`, "[redacted]", "[redacted]", "after"]);
  });

  test("ordinary code and names are left alone", () => {
    const code = "const apiKey = getKey();\nPATH=/usr/bin\nMODE=fast\nkeyboard = 1";
    expect(scrubText(code)).toBe(code);
  });
});
