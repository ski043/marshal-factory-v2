/** A token GitHub's own clip cut short (a review body, a name) no longer matches the full shapes, so any prefix goes. */
export const TOKEN_FRAGMENT = /sft1\.[A-Za-z0-9_.-]*|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*/g;
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|DATABASE_URL/i;

export const DISPLAY_LINE_MAX = 2_000;
const REDACTED = "[redacted]";

const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b[@-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[​-‏‪-‮⁠⁦-⁩﻿]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const marker = (char: string) => `⟦U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`;
const cut = (line: string) => (line.length > DISPLAY_LINE_MAX ? `${line.slice(0, DISPLAY_LINE_MAX)}…` : line);

/**
 * Removes ANSI, CSI and OSC sequences and every C0 and C1 control but \n and \t. Marks bidi controls and zero-width
 * characters visibly, as ⟦U+202E⟧. Cuts lines at DISPLAY_LINE_MAX characters.
 */
export function sanitizeDisplay(text: string): string {
  return text.replace(LONE_SURROGATE, "�").replace(ESCAPES, "").replace(CONTROLS, "").replace(INVISIBLE, marker).split("\n").map(cut).join("\n");
}

export const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const SHAPES = [TOKEN_FRAGMENT, /\bsk-ant-[A-Za-z0-9_-]+/g, PEM_BLOCK];
const ASSIGNMENT = /\b([A-Z][A-Z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;

const redactLines = (match: string) => match.replace(/[^\n]+/g, REDACTED);

/**
 * Replaces token shapes, PEM blocks and the value of NAME=value where the name looks like a secret's with [redacted].
 * A match across lines becomes one [redacted] per line, so the text keeps its line count.
 */
export function scrubText(text: string): string {
  const shaped = SHAPES.reduce((out, shape) => out.replace(shape, redactLines), text);
  return shaped.replace(ASSIGNMENT, (whole, name: string) => (SECRET_NAME.test(name) ? `${name}=${REDACTED}` : whole));
}

/** Sanitizes each line alone, then scrubs the lines as one text, so a secret across lines is redacted on all of them. */
export function scrubLines(lines: readonly string[]): string[] {
  return scrubText(lines.map(sanitizeDisplay).join("\n")).split("\n");
}
