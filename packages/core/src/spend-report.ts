import type { HarnessId } from "./harness";
import type { RepoFullName } from "./ids";
import { addModelSpend, computeUsd, type ModelSpend, modelSpendOf, NO_MODEL_SPEND, type TurnMetering } from "./usage";

export interface SpendSubject {
  harness: HarnessId;
  model: string | null;
  repo: RepoFullName;
}

export interface SpendTurn extends SpendSubject {
  metering: TurnMetering;
}

export interface SpendCompute extends SpendSubject {
  seconds: number;
}

export interface SpendLine {
  model: ModelSpend;
  computeSeconds: number;
  turns: number;
}

export const NO_SPEND_LINE: SpendLine = { model: NO_MODEL_SPEND, computeSeconds: 0, turns: 0 };

export interface SpendSummary {
  total: SpendLine;
  byHarness: { harness: HarnessId; line: SpendLine }[];
  byModel: { harness: HarnessId; model: string | null; line: SpendLine }[];
  byRepo: { repo: RepoFullName; line: SpendLine }[];
}

const addLine = (a: SpendLine, b: SpendLine): SpendLine => ({ model: addModelSpend(a.model, b.model), computeSeconds: a.computeSeconds + b.computeSeconds, turns: a.turns + b.turns });

const lineOfTurn = (turn: SpendTurn): SpendLine => ({ model: modelSpendOf([{ metering: turn.metering, ran: true }]), computeSeconds: 0, turns: 1 });

const lineOfCompute = (compute: SpendCompute): SpendLine => ({ ...NO_SPEND_LINE, computeSeconds: compute.seconds });

const knownUsd = (line: SpendLine) => (line.model.usd ?? 0) + computeUsd(line.computeSeconds);

function breakdown<K>(lines: readonly { subject: SpendSubject; line: SpendLine }[], keyOf: (s: SpendSubject) => K, idOf: (k: K) => string): { key: K; line: SpendLine }[] {
  const groups = new Map<string, { key: K; line: SpendLine }>();
  for (const { subject, line } of lines) {
    const key = keyOf(subject);
    const id = idOf(key);
    const group = groups.get(id);
    groups.set(id, { key, line: group ? addLine(group.line, line) : line });
  }
  return [...groups.entries()].sort(([a, x], [b, y]) => knownUsd(y.line) - knownUsd(x.line) || y.line.turns - x.line.turns || a.localeCompare(b)).map(([, group]) => group);
}

/** Turns are the ones that ran and ended in the period; computes are each attempt sandbox's awake time inside it. */
export function summarizeSpend(turns: readonly SpendTurn[], computes: readonly SpendCompute[]): SpendSummary {
  const lines = [...turns.map((t) => ({ subject: t, line: lineOfTurn(t) })), ...computes.filter((c) => c.seconds > 0).map((c) => ({ subject: c, line: lineOfCompute(c) }))];
  return {
    total: lines.reduce((total, { line }) => addLine(total, line), NO_SPEND_LINE),
    byHarness: breakdown(lines, (s) => s.harness, (h) => h).map(({ key, line }) => ({ harness: key, line })),
    byModel: breakdown(lines, (s) => ({ harness: s.harness, model: s.model }), (k) => `${k.harness}\n${k.model ?? ""}`).map(({ key, line }) => ({ ...key, line })),
    byRepo: breakdown(lines, (s) => s.repo, (r) => r).map(({ key, line }) => ({ repo: key, line })),
  };
}
