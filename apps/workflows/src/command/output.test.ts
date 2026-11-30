import { describe, expect, test } from "bun:test";
import { Output } from "./output";

const SECRETS = {
  anthropic: "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV_wxyz-0123456789",
  turn: "sft1.dHVybl9hYmM.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ABCDEFG",
  ghp: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
  ghs: "ghs_abcdefghijklmnopqrstuvwxyz0123456789AB",
  pat: "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789",
};
const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAxxSECRETBODYLINE1\nSECRETBODYLINE2abcdef\nSECRETBODYLINE3\n-----END RSA PRIVATE KEY-----";
const INVISIBLES = ["​", "‍", "‮", "⁦", "⁠", "﻿"];

const take = (output: Output) =>
  output
    .take()
    .map((chunk) => chunk.text)
    .join("");

/** Pushes the stream to stdout cut at each offset, and returns everything stored. */
function stored(stream: string, cuts: readonly number[] = []): string {
  const output = new Output();
  let from = 0;
  let out = "";
  for (const to of [...cuts, stream.length]) {
    output.push("out", stream.slice(from, to));
    from = to;
    out += take(output);
  }
  output.end();
  return out + take(output);
}

const everyCut = (stream: string) => Array.from({ length: stream.length - 1 }, (_, i) => [i + 1]);

function expectClean(stream: string, leaks: readonly string[], cutSets: readonly (readonly number[])[] = [[]]) {
  for (const cuts of cutSets) {
    const out = stored(stream, cuts);
    for (const leak of leaks) expect(out, `cut at ${JSON.stringify(cuts)}`).not.toContain(leak);
  }
}

describe("a command's output is scrubbed whole, whatever splits it", () => {
  test("a token with a zero-width or bidi character inside it is redacted whole, and the character is still marked outside a secret", () => {
    for (const [name, secret] of Object.entries(SECRETS))
      for (const invisible of INVISIBLES) {
        const out = stored(`v ${secret.slice(0, 10)}${invisible}${secret.slice(10)} x\n`);
        expect(out, `${name} split by U+${invisible.charCodeAt(0).toString(16)}`).toBe("v [redacted] x\n");
      }
    expect(stored("admin‮gnp.exe\n")).toBe("admin⟦U+202E⟧gnp.exe\n");
  });

  test("a word character joined to a token by an invisible does not hide it", () => {
    expect(stored(`x​${SECRETS.anthropic}\n`)).not.toContain("ABCDEFGH");
  });

  test("a token split at any byte across exec chunks, with ANSI inside, or assigned to a secret name is redacted", () => {
    for (const secret of Object.values(SECRETS)) {
      const line = `before\nvalue ${secret} after\nend\n`;
      expectClean(line, [secret.slice(8)], everyCut(line));
      const ansi = `v \u001b[31m${secret.slice(0, 10)}\u001b[0m${secret.slice(10)} x\n`;
      expectClean(ansi, [secret.slice(12)], everyCut(ansi));
      const assigned = `API_KEY=${secret}\nTOKEN="${secret}"\nexport SECRET_VAL='${secret}'\n`;
      expectClean(assigned, [secret.slice(8)], everyCut(assigned));
    }
  });

  test("a PEM block is redacted at every cut, unclosed, and when its BEGIN sits past the display cut", () => {
    const block = `a\n${PEM}\nb\n`;
    expectClean(block, ["SECRETBODYLINE"], everyCut(block));
    const pairs: number[][] = [];
    for (let i = 1; i < block.length; i += 3) for (let j = i + 1; j < block.length; j += 7) pairs.push([i, j]);
    expectClean(block, ["SECRETBODYLINE"], pairs);
    expectClean("-----BEGIN PRIVATE KEY-----\nLEAKA\nLEAKB\n", ["LEAK"], everyCut("-----BEGIN PRIVATE KEY-----\nLEAKA\nLEAKB\n"));
    expectClean(`${"z".repeat(2_500)}-----BEGIN PRIVATE KEY-----\nLEAKP\n-----END PRIVATE KEY-----\nafter\n`, ["LEAKP"], [[], [2_510], [2_530]]);
  });

  test("a PEM block whose BEGIN is in the dropped part of a line over the hold is redacted", () => {
    const stream = `${"y".repeat(17_000)}-----BEGIN PRIVATE KEY-----\nLEAKR\nLEAKS\n-----END PRIVATE KEY-----\nafter\n`;
    expectClean(stream, ["LEAKR", "LEAKS"], [[], [16_001], [17_010], [16_001, 17_013]]);
    expect(stored(stream, [16_001]).endsWith("after\n"), "the block's END lets the lines after it through").toBe(true);
    expectClean(`${"x".repeat(20_000)}\n-----BEGIN PRIVATE KEY-----\nLEAKQ\n-----END PRIVATE KEY-----\n`, ["LEAKQ"], [[], [17_000], [20_001]]);
  });

  test("a PEM block whose BEGIN is on stdout and whose body is on stderr is redacted", () => {
    const output = new Output();
    output.push("out", "-----BEGIN PRIVATE KEY-----\n");
    output.push("err", "LEAKERR1\nLEAKERR2\n");
    output.push("out", "-----END PRIVATE KEY-----\n");
    output.push("err", "plain\n");
    output.end();
    const out = take(output);
    expect(out).not.toContain("LEAKERR");
    expect(out.endsWith("plain\n"), "the END on stdout closes the block for stderr too").toBe(true);
  });

  test("a stream's line held while the other stream is inside a key is redacted, even when the key closes before the line ends", () => {
    const output = new Output();
    output.push("out", "-----BEGIN PRIVATE KEY-----\nbody\n");
    output.push("err", "LEAKHELD");
    output.push("out", "-----END PRIVATE KEY-----\n");
    output.push("err", "\nplain\n");
    output.end();
    const out = take(output);
    expect(out).not.toContain("LEAKHELD");
    expect(out.endsWith("plain\n")).toBe(true);
  });

  test("a BEGIN still held in one stream's unfinished line redacts what the other stream prints", () => {
    const output = new Output();
    output.push("out", "-----BEGIN PRIVATE KEY-----");
    output.push("err", "LEAKBODY\n");
    output.push("out", "\n-----END PRIVATE KEY-----\n");
    output.push("err", "plain\n");
    output.end();
    const out = take(output);
    expect(out).not.toContain("LEAKBODY");
    expect(out.endsWith("plain\n")).toBe(true);
  });

  test("a secret at the edges of a long line is redacted", () => {
    for (const at of [1_950, 1_990, 2_000, 2_010, 15_990, 16_000, 16_010, 17_000]) {
      const line = `${"a".repeat(at)}${SECRETS.anthropic}${"b".repeat(50)}\nnext ${SECRETS.ghp}\n`;
      expectClean(line, [SECRETS.anthropic.slice(8), SECRETS.ghp.slice(8)], [[], [at], [at + 5], [16_001], [100, at + 3]]);
    }
  });
});
