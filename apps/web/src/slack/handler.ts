import { can, jobId, jobPath, type Principal, RepoFullName, type TaskStarter } from "@factory/core";
import { type Db, jobTitle, loadSettings, listRepos, principalOfExternal, recordSourceDelivery, sourceConfig } from "@factory/db";
import { clip, TASK_MAX } from "@factory/events";
import {
  ACTION_RIGHT,
  commandExternalId,
  composer,
  ephemeral,
  filed,
  fromMrkdwn,
  type IntakeResult,
  intake,
  linkPrompt,
  shortcutExternalId,
  noRepos,
  parseSlackCommand,
  parseSlackInteraction,
  shortcutTask,
  hasFreshSignatureHeaders,
  SLACK_REQUEST_MAX_BYTES,
  type SlackReply,
  type SlackRequest,
  USAGE,
  verifySlackSignature,
} from "@factory/sources";
import { readCapped } from "../lib/read-capped";
import { actOnNotice } from "./act";

export type SlackRoute = "commands" | "interactions";

export interface SlackDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  signingSecret: () => Promise<string | null>;
  baseUrl: string;
  afterResponse: (work: () => Promise<void>) => void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: () => Date;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export type Acting = Exclude<SlackRequest, { kind: "ignore" }>;

export const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "info", component: "slack", msg, ...fields }));

const ack = () => new Response(null, { status: 200 });

/** Slack waits 3 seconds, so anything slower than a database read answers through the response_url after the response. */
export async function handleSlack(request: Request, route: SlackRoute, deps: SlackDeps): Promise<Response> {
  const say = deps.log ?? log;
  const now = (deps.clock ?? (() => new Date()))();
  const body = await readCapped(request, SLACK_REQUEST_MAX_BYTES);
  if (!body) return new Response("payload too large", { status: 413 });
  if (!hasFreshSignatureHeaders(request.headers, now)) return refuseSignature(say, route, "missing or stale");
  const secret = await deps.signingSecret();
  if (!secret) return new Response("slack is not connected", { status: 503 });
  if (!verifySlackSignature(request.headers, body, secret, now)) return refuseSignature(say, route, "mismatch");
  const connection = await sourceConfig(deps.db, "slack");
  const teamId = connection?.state === "connected" ? connection.config.teamId : null;
  if (!teamId) return new Response("slack is not connected", { status: 503 });
  const text = Buffer.from(body).toString("utf8");
  const parsed = route === "commands" ? parseSlackCommand(text) : parseSlackInteraction(text);
  if (parsed.kind === "ignore") return ack();
  if (parsed.who.team !== teamId) {
    say("request from another workspace refused", { team: parsed.who.team });
    return new Response(null, { status: 403 });
  }
  const me = await principalOfExternal(deps.db, "slack", parsed.who.user, parsed.who.team);
  if (!me) return reply(deps, parsed, linkPrompt(new URL("/account#linked-accounts", deps.baseUrl).href));
  const right = parsed.kind === "act" ? ACTION_RIGHT[parsed.press.action] : "file";
  if (!can(me.role, right)) return reply(deps, parsed, ephemeral("Your factory role does not allow that."));
  const recorded = await recordSourceDelivery(deps.db, "slack", parsed.triggerId, { event: `slack.${parsed.kind}`, verdict: verdictOf(parsed) });
  say("request recorded", { kind: parsed.kind, duplicate: recorded.duplicate });
  if (recorded.duplicate) return ack();
  switch (parsed.kind) {
    case "command":
      return Response.json(await commandReply(deps, parsed));
    case "shortcut":
      return reply(deps, parsed, await shortcutReply(deps, parsed));
    case "file":
      deps.afterResponse(() => fileJob(deps, me, parsed));
      return ack();
    case "act":
      deps.afterResponse(() => actOnNotice(deps, me, parsed, (message) => respond(deps, parsed.responseUrl, message)));
      return ack();
  }
}

function refuseSignature(say: (msg: string, fields: Record<string, unknown>) => void, route: SlackRoute, why: string): Response {
  say("slack signature refused", { route, why });
  return new Response("invalid signature", { status: 401 });
}

function verdictOf(request: Acting): string {
  switch (request.kind) {
    case "command":
      return "composer";
    case "shortcut":
      return `composer for ${shortcutExternalId(request.message.channel, request.message.ts, request.triggerId)}`;
    case "file":
      return `filing ${request.externalId}`;
    case "act":
      return `${request.press.action} on ${request.rowId}`;
  }
}

/** A slash command answers in its HTTP response; an interaction's response body is ignored, so it answers through its response_url. */
function reply(deps: SlackDeps, request: Acting, message: SlackReply): Response {
  if (request.kind === "command") return Response.json(message);
  deps.afterResponse(() => respond(deps, request.responseUrl, message));
  return ack();
}

async function respond(deps: SlackDeps, url: string, message: SlackReply): Promise<void> {
  try {
    const response = await (deps.fetch ?? fetch)(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) (deps.log ?? log)("slack refused a reply", { status: response.status });
  } catch (error) {
    (deps.log ?? log)("a reply did not reach slack", { error: String(error) });
  }
}

const enabledRepos = async (db: Db) => (await listRepos(db)).filter((repo) => repo.enabled).map((repo) => repo.fullName);

async function commandReply(deps: SlackDeps, request: Extract<Acting, { kind: "command" }>): Promise<SlackReply> {
  if (request.text.trim().toLowerCase() === "help") return ephemeral(USAGE);
  const repos = await enabledRepos(deps.db);
  if (repos.length === 0) return noRepos(new URL("/repos", deps.baseUrl).href);
  return composer({ externalId: commandExternalId(request.triggerId), task: fromMrkdwn(request.text), repos, heading: "File a job for the factory." });
}

async function shortcutReply(deps: SlackDeps, request: Extract<Acting, { kind: "shortcut" }>): Promise<SlackReply> {
  const externalId = shortcutExternalId(request.message.channel, request.message.ts, request.triggerId);
  const repos = await enabledRepos(deps.db);
  if (repos.length === 0) return noRepos(new URL("/repos", deps.baseUrl).href);
  return composer({ externalId, task: shortcutTask(request.message.text, request.permalink), repos, heading: "Send this message to the factory." });
}

const jobUrl = (deps: SlackDeps, externalId: string) => new URL(jobPath(jobId("slack", externalId)), deps.baseUrl).href;

function refusalText(refused: Extract<IntakeResult, { kind: "refused" }>, repo: RepoFullName): string {
  switch (refused.reason) {
    case "repo_unavailable":
      return `${repo} is not an enabled repository any more. Pick another one.`;
  }
}

async function fileJob(deps: SlackDeps, me: Principal, request: Extract<Acting, { kind: "file" }>): Promise<void> {
  const answer = (message: SlackReply) => respond(deps, request.responseUrl, message);
  const task = clip(request.task.trim(), TASK_MAX);
  if (!task) return answer(ephemeral("Describe the task first, then press File again."));
  const repo = RepoFullName.safeParse(request.repo);
  if (!repo.success) return answer(ephemeral("Pick a repository, then press File again."));
  try {
    const job = jobId("slack", request.externalId);
    const existing = await jobTitle(deps.db, job);
    if (existing !== null) return answer(filed("already_filed", existing, jobUrl(deps, request.externalId)));
    const result = await intake({ db: deps.db, tasks: deps.tasks, settings: await loadSettings(deps.db), log: deps.log ?? log }, { source: "slack", externalId: request.externalId, task, repo: repo.data, by: me.actor });
    if (result.kind === "refused") return answer(ephemeral(refusalText(result, repo.data)));
    await answer(filed("filed", (await jobTitle(deps.db, job)) ?? task, jobUrl(deps, request.externalId)));
  } catch (error) {
    (deps.log ?? log)("filing from slack failed", { externalId: request.externalId, error: String(error) });
    await answer(ephemeral("The factory could not file the job. Press File again in a minute."));
  }
}
