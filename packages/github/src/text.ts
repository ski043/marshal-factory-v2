import { PR_BODY_MAX, PR_TITLE_MAX } from "@factory/core";

const ZWSP = "\u200b";
const AT_ENTITY = /&(?:#0*64(?![0-9])|#x0*40(?![0-9a-f])|commat(?![a-z0-9]));?/gi;
const MENTION = /(?<![A-Za-z0-9_])@(?=[A-Za-z0-9])/g;
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;
const REFERENCE = /^\s*:?\s*(?:#|GH-|[\w.-]+\/[\w.-]+#|https?:\/\/)/i;

/**
 * Agent text goes to GitHub as PR title, PR body and commit message. A zero-width space after `@`
 * keeps a mention from notifying anyone, and one inside `fixes`/`closes`/`resolves` before an issue
 * reference keeps a merge from closing that issue. The reader sees the same text.
 */
export function neutralize(text: string): string {
  return text.replace(AT_ENTITY, "@").replace(MENTION, `@${ZWSP}`).replace(CLOSING, (word: string, offset: number, whole: string) =>
    REFERENCE.test(whole.slice(offset + word.length)) ? `${word[0]}${ZWSP}${word.slice(1)}` : word,
  );
}

const HEADER = "> [!NOTE]\n> Written by the Marshal Factory agent. Mentions and issue-closing keywords below are disabled.\n\n";
const FOOTER = "\n\n---\n_End of the agent's text._";

const clip = (text: string, max: number) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

export const prTitle = (title: string) => clip(neutralize(title), PR_TITLE_MAX);

export const prBody = (body: string) => `${HEADER}${clip(neutralize(body), PR_BODY_MAX - HEADER.length - FOOTER.length)}${FOOTER}`;
