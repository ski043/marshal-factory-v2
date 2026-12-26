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

  test("a Unicode tag character is marked", () => {
    expect(sanitizeDisplay("a\u{E0001}b\u{E0041}\u{E007F}c")).toBe("a⟦U+E0001⟧b⟦U+E0041⟧⟦U+E007F⟧c");
    expect(sanitizeDisplay("an emoji \u{1F600} stays")).toBe("an emoji \u{1F600} stays");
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

  test("OpenAI project keys and Render keys are redacted", () => {
    expect(scrubText(`openai sk-proj-${"a".repeat(20)}_${"B".repeat(20)} render rnd_${"c".repeat(28)} end`)).toBe("openai [redacted] render [redacted] end");
    expect(scrubText("rnd_seed = rnd_next(rnd_state)")).toBe("rnd_seed = rnd_next(rnd_state)");
  });

  test("an Authorization header's credential is redacted", () => {
    expect(scrubText(`Authorization: Bearer ${"t".repeat(30)}`)).toBe("Authorization: Bearer [redacted]");
    expect(scrubText('curl -H "authorization: Basic dXNlcjpwYXNzd29yZA==" https://api.example')).toBe('curl -H "authorization: Basic [redacted]" https://api.example');
    expect(scrubText(`{"Authorization": "token ${"t".repeat(30)}"}`)).toBe('{"Authorization": "token [redacted]"}');
    expect(scrubText(`Proxy-Authorization: bearer ${"k".repeat(32)}\nHost: api.example`)).toBe("Proxy-Authorization: bearer [redacted]\nHost: api.example");
  });

  test("a secret-named assignment in lower or mixed case is redacted", () => {
    expect(scrubText("https://api.example/v1?api_key=abc123&page=2")).toBe("https://api.example/v1?api_key=[redacted]&page=2");
    expect(scrubText(`client --access-token=abc123 apiKey="two words" db_password='x y' retries=3`)).toBe("client --access-token=[redacted] apiKey=[redacted] db_password=[redacted] retries=3");
    expect(scrubText("curl --my-very-long-x-api-key=abc123")).toBe("curl --my-very-long-x-api-key=[redacted]");
  });

  test("a JSON member named like a secret is redacted", () => {
    expect(scrubText('{"API_TOKEN": "abc123", "name": "factory"}')).toBe('{"API_TOKEN": "[redacted]", "name": "factory"}');
    expect(scrubText('{"access_token":"a\\"b c","expires_in":3600,"clientSecret":"s3"}')).toBe('{"access_token":"[redacted]","expires_in":3600,"clientSecret":"[redacted]"}');
    expect(scrubText('{"password": "", "token": null}')).toBe('{"password": "", "token": null}');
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

  test("a tag character inside a token or a secret's name does not split it", () => {
    const key = `sk-proj-${"z".repeat(40)}`;
    expect(scrubText(`key ${key.slice(0, 12)}\u{E0041}${key.slice(12)} end`)).toBe("key [redacted] end");
    expect(scrubText("api\u{E0020}_key=abc123 next")).toBe("api\u{E0020}_key=[redacted] next");
  });

  test("scrubLines redacts a PEM block whose BEGIN sits past the display cut", () => {
    const lines = [`${"x".repeat(DISPLAY_LINE_MAX + 500)}-----BEGIN RSA PRIVATE KEY-----`, "MIIEow", "-----END RSA PRIVATE KEY-----", "after"];
    expect(scrubLines(lines)).toEqual([`${"x".repeat(DISPLAY_LINE_MAX)}…`, "[redacted]", "[redacted]", "after"]);
  });

  test("ordinary code and names are left alone", () => {
    const code = "const apiKey = getKey();\nPATH=/usr/bin\nMODE=fast\nkeyboard = 1";
    expect(scrubText(code)).toBe(code);
  });

  test("code that passes a secret along without holding one is left alone", () => {
    const code = [
      "<Row key={item.id} token={token} apiKey={props.apiKey} />",
      "login(password=password, token=tok)",
      "fetch(`/v1?token=${token}&page=2`)",
      'curl -H "Authorization: Bearer $TOKEN" "https://api.example?api_key=$KEY"',
      'headers = {"Authorization": f"Bearer {token}"}',
      "tokens.filter(token=>token.live).map((token)=>token.id)",
      'config = {"password": "${DB_PASSWORD}", "token": "<your token>"}',
      "if (token==null) return; // Authorization: required",
      'const label = many ? "secret" : "secrets";',
      'cookies.some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))',
      `printf 'token=%s\\n' "$API_TOKEN" > out.txt`,
      "const headers = { authorization: request.authorization, Authorization: `Bearer ${token}` };",
      "monkey=1 author=jan keyboard=us",
    ].join("\n");
    expect(scrubText(code)).toBe(code);
  });
});
