import {
  type Effect,
  effectBackoff,
  type EffectOf,
  type EffectOp,
  type EffectResult,
  type EffectResultOf,
  type JobProgress,
  type JobStep,
  mergeGate,
  STOPPED_MERGE,
  type PrObservation,
  type RunMemory,
} from "@factory/core";
import { failEffect, finishEffect, startEffect } from "@factory/db";
import { clip } from "@factory/events";
import { GitHubError, GrantMissing, jobCommentMarker, type PrReader } from "@factory/github";
import type { JobDeps } from "./deps";
import { readFailureOf } from "./read-failure";

export interface EffectContext {
  deps: JobDeps;
  p: JobProgress;
  reader: PrReader;
  gate: Extract<JobStep, { kind: "perform_effect" }>["gate"];
}

type Perform<Op extends EffectOp> = (ctx: EffectContext, effect: EffectOf<Op>) => Promise<EffectResultOf<Op>>;

const short = (sha: string) => sha.slice(0, 7);

/** Merged at the pinned head by the App, which authored the PR: a human's merge of the same head stays the observer's to record. */
const ours = (pull: Pick<PrObservation, "headSha" | "mergedSha" | "mergedBy" | "author">, e: EffectOf<"merge_pr">) => pull.headSha === e.headSha && pull.mergedSha !== null && pull.mergedBy === pull.author;

async function mergePr(ctx: EffectContext, e: EffectOf<"merge_pr">): Promise<EffectResultOf<"merge_pr">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  if (!ctx.gate) throw new Error(`merge effect ${e.id} has no decision input`);
  // The run observed the PR moments ago, so a replay after a crash finds our own merge there and sends no second PUT.
  const pull = ctx.gate.observed;
  if (pull.state === "merged") return ours(pull, e) ? { kind: "merged", mergeSha: pull.mergedSha ?? "", method: e.method } : { kind: "head_moved" };
  if (pull.state !== "open" || pull.headSha !== e.headSha) return { kind: "head_moved" };
  if (p.intents.stop) return { kind: "refused", reasons: [STOPPED_MERGE] };
  const gate = mergeGate(ctx.gate, e.via);
  if (gate.length > 0) return { kind: "refused", reasons: gate };
  const checks = ctx.gate.pr.checks.kind === "read" && ctx.gate.pr.checks.value.kind === "success" ? ctx.gate.pr.checks.value.names : [];
  const message =
    checks.length > 0
      ? `Merged by Marshal Factory after ${checks.join(", ")} passed at ${short(e.headSha)}.`
      : `Merged by Marshal Factory at ${short(e.headSha)} on the owner's approval; no CI ran on this repo.`;
  const answer = await reader.merge(repo, e.number, { sha: e.headSha, method: e.method, message });
  await deps.crash("after-github-merge");
  switch (answer.kind) {
    case "merged":
      return { kind: "merged", mergeSha: answer.sha, method: e.method };
    case "head_moved":
      return { kind: "head_moved" };
    case "refused": {
      const again = await reader.pull(repo, e.number);
      if (again.state === "merged" && ours(again, e)) return { kind: "merged", mergeSha: again.mergedSha ?? "", method: e.method };
      return { kind: "blocked", message: answer.message };
    }
  }
}

export function commentBody(p: JobProgress, e: EffectOf<"pr_comment">): string {
  const lines = [jobCommentMarker(p.job.id), "**Marshal Factory**", ""];
  const d = p.decision;
  if (e.event === "merged") lines.push(`Merged at ${short(e.cause)}.`);
  else if (e.event === "stopped") lines.push("The job was stopped. The factory does not act on this pull request any more.");
  else if (d?.outcome === "would_merge") lines.push(`Would merge ${short(d.headSha)}: nothing blocks it, but autonomy is trial, so the owner presses Merge.`);
  else if (d) {
    lines.push(`Handed over to the owner at ${short(d.headSha)}.`);
    const list = (title: string, items: string[]) => (items.length > 0 ? [``, title, ...items.map((i) => `- ${i.startsWith("The agent isn't confident") ? "The agent isn't confident; its reason is on the job page." : i}`)] : []);
    lines.push(...list("What blocks any merge:", d.blockers), ...list("Why the factory does not merge on its own:", d.reasons));
  }
  return lines.join("\n");
}

async function prComment(ctx: EffectContext, e: EffectOf<"pr_comment">): Promise<EffectResultOf<"pr_comment">> {
  const { p, reader } = ctx;
  if (!p.pr || p.pr.number !== e.number) return { kind: "refused", reasons: [`#${e.number} is not this job's pull request${p.pr ? ` (#${p.pr.number})` : ""}.`] };
  const bot = p.pr.observed?.author;
  if (!bot?.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] };
  const { commentId, action } = await reader.upsertComment(p.job.repo, e.number, jobCommentMarker(p.job.id), commentBody(p, e), bot);
  return { kind: "commented", commentId, action };
}

export const EFFECTS: { readonly [Op in EffectOp]: Perform<Op> } = { merge_pr: mergePr, pr_comment: prComment };

const perform = <Op extends EffectOp>(ctx: EffectContext, effect: EffectOf<Op>): Promise<EffectResult> => (EFFECTS[effect.op] as Perform<Op>)(ctx, effect);

/** GitHub's text and the gate's reasons, cut to what effect.finished stores. */
function storable(result: EffectResult): EffectResult {
  if (result.kind === "blocked") return { ...result, message: clip(result.message, 1_000) };
  if (result.kind === "refused") return { ...result, reasons: result.reasons.slice(0, 40).map((r) => clip(r, 500)) };
  return result;
}

function refusalResult(effect: Effect, error: unknown): EffectResult | null {
  if (readFailureOf(error) !== "refused") return null;
  const message = error instanceof GitHubError ? (error.githubMessage ?? error.message) : error instanceof GrantMissing ? `The App lacks ${error.needs.join(", ")}: ${error.detail}` : String(error);
  return effect.op === "merge_pr" ? { kind: "blocked", message } : { kind: "refused", reasons: [message] };
}

export async function performEffect(deps: JobDeps, p: JobProgress, step: Extract<JobStep, { kind: "perform_effect" }>, reads: RunMemory): Promise<RunMemory> {
  const { effect, attempt } = step;
  const log = (msg: string, fields: Record<string, unknown> = {}) => deps.log(msg, { job: p.job.id, effect: effect.id, op: effect.op, attempt, ...fields });
  if (step.fresh) {
    const started = await startEffect(deps.db, p, effect, attempt, deps.runId, deps.clock());
    log("reactor started an effect", { started });
    if (started !== "recorded") return reads;
  }
  const reader = await deps.prReader();
  if (!reader) {
    await failEffect(deps.db, p, effect, attempt, "no GitHub App is set up", effectBackoff(attempt, deps.clock()));
    return reads;
  }
  const started = deps.clock().getTime();
  let result: EffectResult;
  try {
    result = await perform({ deps, p, reader, gate: step.gate }, effect);
  } catch (error) {
    const refused = refusalResult(effect, error);
    if (!refused) {
      if (readFailureOf(error) !== "outage") throw error;
      const nextAt = effectBackoff(attempt, deps.clock());
      const failed = await failEffect(deps.db, p, effect, attempt, error instanceof Error ? error.message : String(error), nextAt);
      log("reactor effect failed", { failed, nextAt, githubGets: reader.reads().gets });
      return { ...reads, githubGets: reader.reads().gets };
    }
    result = refused;
  }
  const finished = await finishEffect(deps.db, p, effect, attempt, storable(result));
  log("reactor finished an effect", { result, finished, ms: deps.clock().getTime() - started, githubGets: reader.reads().gets });
  return { ...reads, githubGets: reader.reads().gets, pr: result.kind === "head_moved" ? null : reads.pr };
}
