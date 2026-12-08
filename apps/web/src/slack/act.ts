import { boardCard, inboxItemOf, type Principal, slackSyncKey } from "@factory/core";
import { type IntentRefusal, loadBoardRow, pressSlackMessage, slackMessageById, submitIntent } from "@factory/db";
import { ephemeral, pendingText, pressRequestId, renderNotice, type SlackPress, slackIntent, type SlackReply } from "@factory/sources";
import { dismissMessage, NO_TEXT, retryJobMessage } from "../jobs/refusals";
import { type Acting, log, type SlackDeps } from "./context";

type Act = Extract<Acting, { kind: "act" }>;

export function refusalText(press: SlackPress, refusal: IntentRefusal): string {
  switch (refusal.refusal) {
    case "already_answered":
      return "Someone already answered this question.";
    case "question_closed":
      return "This question is closed.";
    case "not_an_option":
      return "The question did not offer that option.";
    case "held_by":
      return NO_TEXT.held_by;
    case "already_stopped":
      return NO_TEXT.stopping;
    case "role":
      return NO_TEXT.role;
    default:
      if ("merge" in refusal && refusal.merge === "head_moved") return "The pull request changed since this message was sent. The message updates in a moment; review the new head before you approve.";
      if (press.action === "retry_job") return retryJobMessage(refusal);
      if (press.action === "dismiss") return dismissMessage(refusal);
      return NO_TEXT.not_offered;
  }
}

export async function actOnNotice(deps: SlackDeps, me: Principal, request: Act, answer: (message: SlackReply) => Promise<void>): Promise<void> {
  const say = deps.log ?? log;
  try {
    const row = await slackMessageById(deps.db, request.rowId);
    if (!row || row.state === "resolved") return answer(ephemeral("This notification is already settled. Open the dashboard for the job's current state."));
    const now = (deps.clock ?? (() => new Date()))();
    const found = await loadBoardRow(deps.db, row.job);
    const card = found && boardCard(found, now);
    const item = card && inboxItemOf(card, now);
    if (!card || !item || item.key !== row.itemKey) {
      await kick(deps, request.triggerId);
      return answer(ephemeral("The job moved on since this message was sent. It updates in a moment."));
    }
    const built = slackIntent(request.press, card, row.itemKey, pressRequestId(request.triggerId));
    if (built.kind === "refused") return answer(ephemeral(built.message));
    const result = await submitIntent(deps.db, deps.tasks, me, row.job, built.intent);
    say("slack press", { action: request.press.action, job: row.job, ok: result.ok });
    if (!result.ok) return answer(ephemeral(refusalText(request.press, result)));
    const pending = pendingText(request.press, me.login);
    if (await pressSlackMessage(deps.db, row.id, pending, now)) await answer({ replace_original: true, ...renderNotice(item, { baseUrl: deps.baseUrl }, { kind: "pending", text: pending }) });
    await kick(deps, request.triggerId);
  } catch (error) {
    say("a slack press failed", { action: request.press.action, error: String(error) });
    await answer(ephemeral("The factory could not record that. Press again in a minute, or use the dashboard."));
  }
}

async function kick(deps: SlackDeps, triggerId: string): Promise<void> {
  try {
    await (await deps.tasks()).start("slackSync", [{ at: new Date().toISOString() }], slackSyncKey({ delivery: triggerId }));
  } catch (error) {
    (deps.log ?? log)("slackSync did not start; reconcile syncs within a minute", { error: String(error) });
  }
}
