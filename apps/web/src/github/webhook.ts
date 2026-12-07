import { externalIdOf, hintKick, ingestKey, type JobId, mainPushTouches, type RepoFullName, syncRepoKey, type TaskStarter, watchHintKick } from "@factory/core";
import { type Db, isRegisteredRepo, kickJobs, loadRepoRecipe, recordDelivery } from "@factory/db";
import { type Delivery, parseDelivery, WEBHOOK_MAX_BYTES } from "@factory/github";
import { admits, githubIssues, type SourceEvent } from "@factory/sources";

export interface WebhookDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  secret: () => Promise<string | null>;
  afterResponse: (work: () => Promise<void>) => void;
  clock?: () => Date;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "info", component: "webhook", msg, ...fields }));

async function readCapped(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > WEBHOOK_MAX_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > WEBHOOK_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks);
}

export async function handleGitHubWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  const clock = deps.clock ?? (() => new Date());
  const say = deps.log ?? log;
  const receivedAt = clock();
  const body = await readCapped(request);
  if (!body) return new Response("payload too large", { status: 413 });
  const secret = await deps.secret();
  if (!secret) {
    say("webhook secret not configured; press Configure webhook on /setup/github-app", {});
    return new Response("webhook secret not configured", { status: 503 });
  }
  const parsed = parseDelivery(request.headers, body, secret);
  if (parsed.kind !== "ok") {
    // A rotation GitHub applied but answered 5xx leaves the two sides on different secrets; this line is how that shows.
    const header = (name: string) => request.headers.get(name)?.slice(0, 100) ?? null;
    say("delivery refused", { status: parsed.status, event: header("x-github-event"), delivery: header("x-github-delivery") });
    return new Response(null, { status: parsed.status });
  }
  const event = parsed.delivery.issue ? githubIssues.parse(parsed.delivery.issue) : null;
  const admitted = event !== null && (await admits(deps.db, event));
  const recorded = await recordDelivery(deps.db, parsed.delivery, receivedAt, clock, event && verdictOf(event, admitted));
  say("delivery recorded", { delivery: parsed.delivery.id, event: parsed.delivery.name, duplicate: recorded.duplicate, jobs: recorded.jobs.length, ms: clock().getTime() - receivedAt.getTime() });
  if (recorded.jobs.length > 0) deps.afterResponse(() => kick(deps, recorded.jobs, recorded.watched, receivedAt));
  const recipeSync = recorded.duplicate ? null : await recipeSyncOf(deps.db, parsed.delivery);
  if (recipeSync) deps.afterResponse(() => syncRecipe(deps, recipeSync.repo, recipeSync.after));
  if (admitted && !recorded.duplicate) deps.afterResponse(() => ingestLater(deps, parsed.delivery.id, event));
  return new Response(null, { status: 202 });
}

/**
 * A push to main of a registered repo that may have changed its recipe or its warm snapshot's files, judged by the recipe
 * last read. The task computes the warm key from main's tree, so a push this lets through by mistake builds nothing.
 */
async function recipeSyncOf(db: Db, delivery: Delivery): Promise<{ repo: RepoFullName; after: string } | null> {
  const push = delivery.mainPush;
  if (!push || !delivery.repo || !(await isRegisteredRepo(db, delivery.repo))) return null;
  const recipe = (await loadRepoRecipe(db, delivery.repo))?.recipe?.recipe;
  return mainPushTouches(recipe, push.touched) ? { repo: delivery.repo, after: push.after } : null;
}

async function syncRecipe(deps: WebhookDeps, repo: RepoFullName, after: string) {
  try {
    await (await deps.tasks()).start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "push", sha: after }));
  } catch (error) {
    (deps.log ?? log)("the recipe read did not start; the Refresh recipe button on /repos starts it", { repo, error: String(error) });
  }
}

const VERDICTS = {
  file: { admitted: "filing", refused: "already filed" },
  stop: { admitted: "stopping", refused: "no running job for" },
  answer: { admitted: "answering", refused: "no open question on" },
} as const satisfies Record<Exclude<SourceEvent["kind"], "ignore">, { admitted: string; refused: string }>;

function verdictOf(event: SourceEvent, admitted: boolean): string {
  if (event.kind === "ignore") return `ignored: ${event.why.replaceAll("_", " ")}`;
  return `${VERDICTS[event.kind][admitted ? "admitted" : "refused"]} ${externalIdOf(event.ref)}`;
}

async function ingestLater(deps: WebhookDeps, delivery: string, event: SourceEvent) {
  try {
    await (await deps.tasks()).start("ingestSource", [{ delivery, event }], ingestKey("github", delivery));
  } catch (error) {
    (deps.log ?? log)("ingestSource did not start; the event applies only if the issue changes again", { delivery, error: String(error) });
  }
}

async function kick(deps: WebhookDeps, jobs: JobId[], watched: JobId[], at: Date) {
  try {
    const tasks = await deps.tasks();
    await kickJobs(tasks, jobs.filter((job) => !watched.includes(job)), hintKick(at));
    if (watched.length > 0) await kickJobs(tasks, watched, watchHintKick(at));
  } catch (error) {
    (deps.log ?? log)("hint kicks did not start; the wake rows stay due", { jobs: jobs.length, error: String(error) });
  }
}
