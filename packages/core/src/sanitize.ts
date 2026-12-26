/** A token GitHub's own clip cut short (a review body, a name) no longer matches the full shapes, so any prefix goes. */
export const TOKEN_FRAGMENT = /sft1\.[A-Za-z0-9_.-]*|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*/g;
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|DATABASE_URL/i;

export const DISPLAY_LINE_MAX = 2_000;
const REDACTED = "[redacted]";

const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b[@-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const ZERO_WIDTH_OR_BIDI = /[​-‏‪-‮⁠⁦-⁩﻿]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const TAG_CHARACTER = /\udb40[\udc00-\udc7f]/;
const INVISIBLE = new RegExp(`${ZERO_WIDTH_OR_BIDI.source}|${TAG_CHARACTER.source}`, "g");
const INVISIBLE_CHAR = new RegExp(INVISIBLE.source);

const marker = (char: string) => `⟦U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟧`;
const cut = (line: string) => (line.length > DISPLAY_LINE_MAX ? `${line.slice(0, DISPLAY_LINE_MAX)}…` : line);

const strip = (text: string) => text.replace(LONE_SURROGATE, "�").replace(ESCAPES, "").replace(CONTROLS, "");
const markAndCut = (text: string) => text.replace(INVISIBLE, marker).split("\n").map(cut).join("\n");

/**
 * Removes ANSI, CSI and OSC sequences and every C0 and C1 control but \n and \t. Marks bidi controls, zero-width
 * characters and Unicode tag characters visibly, as ⟦U+202E⟧. Cuts lines at DISPLAY_LINE_MAX characters.
 */
export function sanitizeDisplay(text: string): string {
  return markAndCut(strip(text));
}

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const PEM_CLOSED = /-----END [A-Z0-9 ]+-----$/;
const SHAPES = [TOKEN_FRAGMENT, /\bsk-(?:ant|proj)-[A-Za-z0-9_-]+/g, /\brnd_[A-Za-z0-9]{16,}/g, /\bxox[abposr]-[A-Za-z0-9-]+/g, /\bxapp-[A-Za-z0-9-]+/g, /\blin_(?:api|oauth)_[A-Za-z0-9]+/g, PEM_BLOCK];
const ASSIGNMENT = /\b([A-Z][A-Z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;
/** At most three hyphenated parts after the first, so a long run of hyphenated words is read in linear time. */
const ANY_CASE_ASSIGNMENT = /(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+){0,3})=("[^"\n]*"|'[^'\n]*'|[^\s"'`&]+)/g;
/** No space before the colon, as JSON is printed, so a ternary (many ? "secret" : "secrets") is not a member. */
const JSON_MEMBER = /"([A-Za-z_][A-Za-z0-9_.-]*)":\s*"((?:\\.|[^"\\\n])+)"/g;
const AUTHORIZATION = /\bauthorization\b["']?[ \t]*[:=][ \t]*["']?(?:bearer|basic|token)[ \t]+([A-Za-z0-9._~+/=-]{8,})/gi;

const ENV_STYLE = /^[A-Z][A-Z0-9_]*$/;
const SECRET_ENDING = /(?:apikey|accesskey|secretkey|privatekey|token|secret|password|passwd|credentials?|databaseurl)$/;
/** Code that names a secret and holds none (token={token}, password=pw, "token=" + value, token=%s), which would otherwise hide the diff under review. */
const NOT_A_VALUE = /^["']?(?:[${<=>)\],;\s]|%[sdvq]\b|[A-Za-z_][A-Za-z_.]*[(),;[\]}])/;

const namesASecret = (name: string) => (ENV_STYLE.test(name) && SECRET_NAME.test(name)) || SECRET_ENDING.test(name.replace(/[_.-]/g, "").toLowerCase());
const holdsASecret = (name: string, value: string) => namesASecret(name) && !NOT_A_VALUE.test(value);

type Span = { from: number; to: number };

const endOf = (m: RegExpExecArray, length: number, before = 0): Span => ({ from: m.index + m[0].length - before - length, to: m.index + m[0].length - before });

function secretSpans(text: string): Span[] {
  const spans = SHAPES.flatMap((shape) => [...text.matchAll(shape)].map((m) => ({ from: m.index, to: m.index + m[0].length })));
  for (const m of text.matchAll(ASSIGNMENT)) if (SECRET_NAME.test(m[1] ?? "")) spans.push({ from: m.index + (m[1] ?? "").length + 1, to: m.index + m[0].length });
  for (const m of text.matchAll(ANY_CASE_ASSIGNMENT)) if (holdsASecret(m[1] ?? "", m[2] ?? "")) spans.push(endOf(m, (m[2] ?? "").length));
  for (const m of text.matchAll(JSON_MEMBER)) if (holdsASecret(m[1] ?? "", m[2] ?? "")) spans.push(endOf(m, (m[2] ?? "").length, 1));
  for (const m of text.matchAll(AUTHORIZATION)) spans.push(endOf(m, (m[1] ?? "").length));
  return spans;
}

function visibleOf(text: string): { visible: string; at: number[] } {
  const at: number[] = [];
  let visible = "";
  let from = 0;
  const keep = (to: number) => {
    for (let i = from; i < to; i++) at.push(i);
    visible += text.slice(from, to);
  };
  for (const hidden of text.matchAll(INVISIBLE)) {
    keep(hidden.index);
    from = hidden.index + hidden[0].length;
  }
  keep(text.length);
  return { visible, at };
}

function spansAcrossInvisibles(text: string): Span[] {
  if (!INVISIBLE_CHAR.test(text)) return [];
  const { visible, at } = visibleOf(text);
  return secretSpans(visible).map(({ from, to }) => ({ from: at[from] ?? 0, to: (at[to - 1] ?? 0) + 1 }));
}

const redactLines = (match: string) => match.replace(/[^\n]+/g, REDACTED);

/**
 * Replaces token shapes, PEM blocks, an Authorization header's credential, and the value of NAME=value or "name": "value"
 * where the name looks like a secret's with [redacted]. A name that isn't upper case must end in a secret's word. Outside
 * an upper-case NAME=value, a value that only passes a secret along ($TOKEN, {token}) stays. A match across lines becomes
 * one [redacted] per line, so the text keeps its line count.
 */
export function scrubText(text: string): string {
  const spans = [...secretSpans(text), ...spansAcrossInvisibles(text)].sort((a, b) => a.from - b.from);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.from < last.to) last.to = Math.max(last.to, span.to);
    else merged.push({ ...span });
  }
  let out = "";
  let at = 0;
  for (const { from, to } of merged) {
    out += text.slice(at, from) + redactLines(text.slice(from, to));
    at = to;
  }
  return out + text.slice(at);
}

/** sanitizeDisplay with every secret scrubText finds redacted whole. */
export function cleanText(text: string): string {
  return markAndCut(scrubText(strip(text)));
}

export function endsInsidePem(text: string): boolean {
  const stripped = strip(text);
  const last = [...(INVISIBLE_CHAR.test(stripped) ? visibleOf(stripped).visible : stripped).matchAll(PEM_BLOCK)].at(-1)?.[0];
  return last !== undefined && !PEM_CLOSED.test(last);
}

/** Cleans the lines as one text, so a secret across lines is redacted on all of them, and returns one line for each. */
export function scrubLines(lines: readonly string[]): string[] {
  return cleanText(lines.join("\n")).split("\n");
}
