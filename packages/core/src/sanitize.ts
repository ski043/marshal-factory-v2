/** A token GitHub's own clip cut short (a review body, a name) no longer matches the full shapes, so any prefix goes. */
export const TOKEN_FRAGMENT = /sft1\.[A-Za-z0-9_.-]*|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*/g;
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|DATABASE_URL/i;

export const DISPLAY_LINE_MAX = 2_000;
const REDACTED = "[redacted]";

const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b[@-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[​-‏‪-‮⁠⁦-⁩﻿]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const INVISIBLE_CHAR = new RegExp(INVISIBLE.source);

const marker = (char: string) => `⟦U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`;
const cut = (line: string) => (line.length > DISPLAY_LINE_MAX ? `${line.slice(0, DISPLAY_LINE_MAX)}…` : line);

const strip = (text: string) => text.replace(LONE_SURROGATE, "�").replace(ESCAPES, "").replace(CONTROLS, "");
const markAndCut = (text: string) => text.replace(INVISIBLE, marker).split("\n").map(cut).join("\n");

/**
 * Removes ANSI, CSI and OSC sequences and every C0 and C1 control but \n and \t. Marks bidi controls and zero-width
 * characters visibly, as ⟦U+202E⟧. Cuts lines at DISPLAY_LINE_MAX characters.
 */
export function sanitizeDisplay(text: string): string {
  return markAndCut(strip(text));
}

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const PEM_CLOSED = /-----END [A-Z0-9 ]+-----$/;
const SHAPES = [TOKEN_FRAGMENT, /\bsk-ant-[A-Za-z0-9_-]+/g, /\bxox[abposr]-[A-Za-z0-9-]+/g, /\bxapp-[A-Za-z0-9-]+/g, /\blin_(?:api|oauth)_[A-Za-z0-9]+/g, PEM_BLOCK];
const ASSIGNMENT = /\b([A-Z][A-Z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;

type Span = { from: number; to: number };

function secretSpans(text: string): Span[] {
  const spans = SHAPES.flatMap((shape) => [...text.matchAll(shape)].map((m) => ({ from: m.index, to: m.index + m[0].length })));
  for (const m of text.matchAll(ASSIGNMENT)) if (SECRET_NAME.test(m[1] ?? "")) spans.push({ from: m.index + (m[1] ?? "").length + 1, to: m.index + m[0].length });
  return spans;
}

function visibleOf(text: string): { visible: string; at: number[] } {
  const at: number[] = [];
  let visible = "";
  for (let i = 0; i < text.length; i++) {
    if (INVISIBLE_CHAR.test(text[i] ?? "")) continue;
    at.push(i);
    visible += text[i];
  }
  return { visible, at };
}

function spansAcrossInvisibles(text: string): Span[] {
  if (!INVISIBLE_CHAR.test(text)) return [];
  const { visible, at } = visibleOf(text);
  return secretSpans(visible).map(({ from, to }) => ({ from: at[from] ?? 0, to: (at[to - 1] ?? 0) + 1 }));
}

const redactLines = (match: string) => match.replace(/[^\n]+/g, REDACTED);

/**
 * Replaces token shapes, PEM blocks and the value of NAME=value where the name looks like a secret's with [redacted].
 * A match across lines becomes one [redacted] per line, so the text keeps its line count.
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
