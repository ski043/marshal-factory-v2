import {
  type Effect,
  effectBackoff,
  type EffectOf,
  type EffectOp,
  type EffectResult,
  type EffectResultOf,
  jobPath,
  type JobProgress,
  markOf,
  type JobStep,
  type PullHead,
  type SourceNote,
  sourceRefOf,
  MERGE_REVERT_FILE_PAGES,
  MERGE_REVERT_POLL,
  mergedByFactory,
  mergeGate,
  STOPPED_MERGE,
  type RunMemory,
} from "@factory/core";
import { failEffect, finishEffect, startEffect } from "@factory/db";
import { clip } from "@factory/events";
import { GitHubError, GrantMissing, GraphQLRefused, jobCommentMarker, neutralize, type PrReader, prTitle, revertMarker, supersededMarker } from "@factory/github";
import { githubLink } from "@factory/sources/link";
import type { JobDeps } from "./deps";
import { readFailureOf } from "./read-failure";

export interface EffectContext {
  deps: JobDeps;
  p: JobProgress;
  reader: PrReader;
  gate: Extract<JobStep, { kind: "perform_effect" }>["gate"];
  observed: PullHead | null;
}

type Perform<Op extends EffectOp> = (ctx: EffectContext, effect: EffectOf<Op>) => Promise<EffectResultOf<Op>>;

const short = (sha: string) => sha.slice(0, 7);


async function mergePr(ctx: EffectContext, e: EffectOf<"merge_pr">): Promise<EffectResultOf<"merge_pr">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  if (!ctx.gate) throw new Error(`merge effect ${e.id} has no decision input`);
  // The run observed the PR moments ago, so a replay after a crash finds our own merge there and sends no second PUT.
  const pull = ctx.gate.observed;
  if (pull.state === "merged") return mergedByFactory(pull, e) ? { kind: "merged", mergeSha: pull.mergedSha ?? "", method: e.method } : { kind: "head_moved" };
  if (pull.state !== "open" || pull.headSha !== e.headSha) return { kind: "head_moved" };
  if (p.intents.stop) return { kind: "refused", reasons: [STOPPED_MERGE] };
  const gate = mergeGate(ctx.gate, e.via);
  if (gate.length > 0) return { kind: "refused", reasons: gate };
  const checks = ctx.gate.pr.checks.kind === "read" && ctx.gate.pr.checks.value.kind === "success" ? ctx.gate.pr.checks.value.names : [];
  const message =
    checks.length > 0
      ? `Merged by Marshal Factory after ${checks.join(", ")} passed at ${short(e.headSha)}.`
      : `Merged by Marshal Factory at ${short(e.headSha)} on the owner's approval; no CI ran on this repo.`;
  const mainBefore = e.method === "rebase" ? await reader.branchHead(repo, ctx.gate.pr.baseRef) : null;
  await deps.crash("before-github-merge");
  const answer = await reader.merge(repo, e.number, { sha: e.headSha, method: e.method, message });
  await deps.crash("after-github-merge");
  switch (answer.kind) {
    case "merged":
      return { kind: "merged", mergeSha: answer.sha, method: e.method, ...(mainBefore ? { mainBefore } : {}) };
    case "head_moved":
      return { kind: "head_moved" };
    case "refused": {
      const again = await reader.pull(repo, e.number);
      if (again.state === "merged" && mergedByFactory(again, e)) return { kind: "merged", mergeSha: again.mergedSha ?? "", method: e.method };
      return { kind: "blocked", message: answer.message };
    }
  }
}

async function revertPr(ctx: EffectContext, e: EffectOf<"revert_pr">): Promise<EffectResultOf<"revert_pr">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  const bot = p.pr?.observed?.author;
  if (!bot?.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author, so it cannot tell its revert PR from another."] };
  const marker = revertMarker(e.mergeId, e.retry);
  const found = await reader.findRevert(repo, e.number, marker, { author: bot });
  if (found) {
    // A replay knows only the PR's current head, so it adopts it only while that head is still GitHub's own revert commit.
    const head = await reader.commit(repo, found.headSha);
    if (!head.byGitHub || head.author !== bot) return { kind: "refused", reasons: [`The revert PR #${found.number} has a commit the factory did not make, so it is not merged.`] };
    return { kind: "revert_opened", number: found.number, headSha: found.headSha, found: true };
  }
  const target = await reader.revertTarget(repo, e.number);
  if (!target.merged) return { kind: "refused", reasons: [`#${e.number} is not merged, so there is nothing to revert.`] };
  const body = [`Main went red at ${short(e.redSha)} after #${e.number} merged: ${e.failed.join(", ")}.`, "Marshal Factory reverts it and merges this PR without waiting for its CI, to restore the code main had before.", "", marker].join("\n");
  const created = await reader.revert(repo, target, { title: prTitle(`Revert "${target.title}" (#${e.number})`), body });
  await deps.crash("after-revert-created");
  return { kind: "revert_opened", number: created.number, headSha: created.headSha, found: false };
}

const sleepTimeout = () => Object.assign(new Error("GitHub had not computed the revert PR's mergeability"), { name: "TimeoutError" });

async function mergeRevert(ctx: EffectContext, e: EffectOf<"merge_revert">): Promise<EffectResultOf<"merge_revert">> {
  const { reader, p, deps } = ctx;
  const repo = p.job.repo;
  let pull = await reader.pull(repo, e.revertNumber);
  if (pull.state === "merged" && pull.mergedSha) return { kind: "merged", mergeSha: pull.mergedSha, method: e.method };
  for (let read = 1; pull.state === "open" && pull.mergeable === "unknown" && read < MERGE_REVERT_POLL.reads; read++) {
    await deps.sleep(MERGE_REVERT_POLL.everyMs);
    pull = await reader.pull(repo, e.revertNumber);
  }
  if (pull.state !== "open") return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} was closed.`] };
  if (pull.headSha !== e.revertHead) return { kind: "refused", reasons: [`The revert PR #${e.revertNumber}'s head moved from ${short(e.revertHead)}, so the factory does not merge it.`] };
  if (pull.mergeable === "unknown") throw sleepTimeout();
  if (pull.mergeable === "conflicting") return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} conflicts with main.`] };
  const [original, revert] = await Promise.all([reader.allFiles(repo, e.number, MERGE_REVERT_FILE_PAGES), reader.allFiles(repo, e.revertNumber, MERGE_REVERT_FILE_PAGES)]);
  if (!original.complete || !revert.complete) return { kind: "refused", reasons: [`#${e.number} or its revert #${e.revertNumber} changes more files than the factory can check in one run, so a human merges the revert.`] };
  const extra = revert.paths.filter((path) => !original.paths.includes(path));
  if (extra.length > 0) return { kind: "refused", reasons: [`The revert PR #${e.revertNumber} touches files #${e.number} did not: ${extra.slice(0, 5).join(", ")}${extra.length > 5 ? ` and ${extra.length - 5} more` : ""}.`] };
  const message = `Reverted by Marshal Factory: main went red at ${short(e.redSha)} (${e.failed.join(", ")}).`;
  const answer = await reader.merge(repo, e.revertNumber, { sha: e.revertHead, method: e.method, message });
  switch (answer.kind) {
    case "merged":
      return { kind: "merged", mergeSha: answer.sha, method: e.method };
    case "head_moved":
      return { kind: "refused", reasons: [`The revert PR #${e.revertNumber}'s head moved before the merge.`] };
    case "refused": {
      const again = await reader.pull(repo, e.revertNumber);
      if (again.state === "merged" && again.mergedSha && again.mergedBy === again.author) return { kind: "merged", mergeSha: again.mergedSha, method: e.method };
      return { kind: "blocked", message: answer.message };
    }
  }
}

export function commentBody(p: JobProgress, e: EffectOf<"pr_comment">): string {
  const lines = [jobCommentMarker(p.job.id), "**Marshal Factory**", ""];
  const d = p.decision;
  const ended = p.merge?.ended.at(-1);
  if (e.event === "reverted" && ended) lines.push(ended.detail);
  else if (e.event === "revert_failed" && ended)
    lines.push(`Main went red after this merge, and the revert failed: ${ended.detail}`, "", ended.retry ? "The owner's Retry revert failed too, so a human must restore main." : "The owner can press Retry revert on the job page.");
  else if (e.event === "merged") lines.push(`Merged at ${short(e.cause)}.`);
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

export function supersededBody(p: JobProgress, e: EffectOf<"close_pr">): string {
  return [
    supersededMarker(p.job.id),
    "**Marshal Factory**",
    "",
    `Superseded by attempt ${e.byAttempt}, which starts fresh from main on a new branch. The factory closes this pull request so nobody merges it by mistake. Its branch stays.`,
  ].join("\n");
}

async function closePr(ctx: EffectContext, e: EffectOf<"close_pr">): Promise<EffectResultOf<"close_pr">> {
  const { p, reader, deps, observed } = ctx;
  if (observed?.number !== e.number) throw new Error(`close effect ${e.id} has no read of #${e.number}`);
  const bot = observed.author;
  if (!bot.endsWith("[bot]")) return { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] };
  const answer = await reader.close(p.job.repo, { number: e.number, headSha: e.headSha }, observed, { marker: supersededMarker(p.job.id), body: supersededBody(p, e) }, bot, {
    afterComment: () => deps.crash("after-close-comment"),
  });
  switch (answer.kind) {
    case "closed":
      return { kind: "closed", commentId: answer.commentId };
    case "already_closed":
    case "already_merged":
      return { kind: answer.kind };
    case "head_moved":
      return { kind: "refused", reasons: [`#${e.number}'s head moved from ${short(e.headSha)} to ${short(answer.headSha)}, so the factory leaves it open.`] };
  }
}

const quoted = (text: string) => neutralize(text).split("\n").map((line) => `> ${line}`).join("\n");

const LAST_ATTEMPT = `That was the factory's last attempt at this issue, so it cannot be retried.`;

export function noteBody(note: SourceNote, jobUrl: string | null): string {
  switch (note.kind) {
    case "claimed":
      return [
        `**Marshal Factory** is working on this issue.${jobUrl ? ` Follow the job at ${jobUrl}.` : ""}`,
        "It comments here when it has a question or if the job fails. Remove the `factory` label or close the issue to stop it.",
      ].join("\n\n");
    case "question": {
      const options = note.options.map((option, i) => `${i + 1}. ${neutralize(option)}`);
      const ask = options.length > 0 ? "Reply with an option number, or write your answer." : "Reply with your answer.";
      return ["**Marshal Factory** has a question:", quoted(note.text), ...(options.length > 0 ? [options.join("\n")] : []), ask].join("\n\n");
    }
    case "retried":
      return `**Marshal Factory** is trying this issue again: attempt ${note.attempt}, on a new branch.${jobUrl ? ` Follow the job at ${jobUrl}.` : ""}`;
    case "failed":
      return [
        `**Marshal Factory** could not finish this issue because ${note.text}.`,
        note.last ? LAST_ATTEMPT : `Add the \`factory\` label again to retry it${jobUrl ? `, or retry it from ${jobUrl}` : ""}.`,
      ].join("\n\n");
    case "stopped":
      return [`**Marshal Factory** stopped working on this issue: the job was stopped${jobUrl ? ` at ${jobUrl}` : ""}.`, note.last ? LAST_ATTEMPT : "Add the `factory` label again to start a new attempt."].join("\n\n");
    case "merged":
      return `**Marshal Factory** merged ${note.url} for this issue.`;
  }
}

/** A replay searches the thread from a minute before the effect first started, which no comment it wrote can predate. */
const NOTE_SEARCH_SLACK_MS = 60_000;

async function sourceNote(ctx: EffectContext, e: EffectOf<"source_note">): Promise<EffectResultOf<"source_note">> {
  const { p, reader, deps } = ctx;
  const ref = sourceRefOf(p.job.id);
  if (!ref) return { kind: "refused", reasons: [`${p.job.id} came from no source thread.`] };
  const since = new Date((p.effects.get(e.id)?.startedAt ?? deps.clock()).getTime() - NOTE_SEARCH_SLACK_MS);
  const origin = await deps.publicUrl();
  const jobUrl = origin ? new URL(jobPath(p.job.id), origin).toString() : null;
  const link = githubLink(reader, deps.db);
  const { commentId, action } = await link.post(ref, e.id, noteBody(e.note, jobUrl), since);
  await deps.crash("after-source-note");
  const state = markOf(e.note);
  if (state) {
    await link.mark(ref, state);
    await deps.crash("after-source-mark");
  }
  return { kind: "commented", commentId, action };
}

export const EFFECTS: { readonly [Op in EffectOp]: Perform<Op> } = { merge_pr: mergePr, revert_pr: revertPr, merge_revert: mergeRevert, pr_comment: prComment, close_pr: closePr, source_note: sourceNote };

const perform = <Op extends EffectOp>(ctx: EffectContext, effect: EffectOf<Op>): Promise<EffectResult> => (EFFECTS[effect.op] as Perform<Op>)(ctx, effect);

/** GitHub's text and the gate's reasons, cut to what effect.finished stores. */
function storable(result: EffectResult): EffectResult {
  if (result.kind === "blocked") return { ...result, message: clip(result.message, 1_000) };
  if (result.kind === "refused") return { ...result, reasons: result.reasons.slice(0, 40).map((r) => clip(r, 500)) };
  return result;
}

function refusalResult(effect: Effect, error: unknown): EffectResult | null {
  if (readFailureOf(error) !== "refused") return null;
  const message =
    error instanceof GitHubError
      ? (error.githubMessage ?? error.message)
      : error instanceof GrantMissing
        ? `The App lacks ${error.needs.join(", ")}: ${error.detail}`
        : error instanceof GraphQLRefused
          ? error.errors.map((e) => e.message).join(" ")
          : String(error);
  return effect.op === "merge_pr" || effect.op === "merge_revert" ? { kind: "blocked", message } : { kind: "refused", reasons: [message] };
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
    result = await perform({ deps, p, reader, gate: step.gate, observed: reads.pr ?? reads.branchPr?.found ?? null }, effect);
  } catch (error) {
    const refused = refusalResult(effect, error);
    if (!refused) {
      if (readFailureOf(error) !== "outage") throw error;
      const nextAt = effectBackoff(attempt, deps.clock());
      const failed = await failEffect(deps.db, p, effect, attempt, error instanceof Error ? error.message : String(error), nextAt);
      log("reactor effect failed", { failed, nextAt, githubGets: reader.reads().gets });
      // The PUT may have landed: the read from before it no longer says whether the PR is open, so the next step reads again.
      return { ...reads, githubGets: reader.reads().gets, pr: effect.op === "merge_pr" ? null : reads.pr };
    }
    result = refused;
  }
  const finished = await finishEffect(deps.db, p, effect, attempt, storable(result));
  log("reactor finished an effect", { result, finished, ms: deps.clock().getTime() - started, githubGets: reader.reads().gets });
  const closed = effect.op === "close_pr";
  return { ...reads, githubGets: reader.reads().gets, pr: result.kind === "head_moved" || closed ? null : reads.pr, branchPr: closed ? null : reads.branchPr };
}
