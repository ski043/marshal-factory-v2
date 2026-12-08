import { boardCard, inboxItemOf, type Principal, slackSyncKey } from "@factory/core";
import { type IntentRefusal, loadBoardRow, slackMessageById, submitIntent } from "@factory/db";
import { ephemeral, pendingText, renderNotice, type SlackPress, slackIntent, type SlackReply, pressRequestId } from "@factory/sources";
import { dismissMessage, NO_TEXT, retryJobMessage } from "../jobs/refusals";
import { type Acting, log, type SlackDeps } from "./handler";

type Act = Extract<Acting, { kind: "act" }>;

function refusalText(press: SlackPress, refusal: IntentRefusal): string {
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
    const built = slackIntent(request.press, card, row.itemKey, pressRequestId(row.itemKey, request.press.action));
    if (built.kind === "refused") return answer(ephemeral(built.message));
    const result = await submitIntent(deps.db, deps.tasks, me, row.job, built.intent);
    say("slack press", { action: request.press.action, job: row.job, ok: result.ok });
    if (!result.ok) return answer(ephemeral(refusalText(request.press, result)));
    const pending = renderNotice(item, { baseUrl: deps.baseUrl, secrets: [] }, { kind: "pending", text: pendingText(request.press, me.login) });
    await answer({ replace_original: true, ...pending });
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
