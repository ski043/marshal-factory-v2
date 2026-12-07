import { AttemptNumber, HINT_BUCKET_MS, jobId, RepoFullName, reportMoveId, type TaskStarter, TurnId } from "@factory/core";
import { append, attemptStream, createDatabase, type Database, dueWakes, insertEvents, isEnabledRepo, jobStream, moveStage, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { attemptStarted, jobClaimed, prOpened } from "@factory/events";
import { describeDb, freshDatabase, type TestDatabase, webhookRequest } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { handleGitHubWebhook, type WebhookDeps } from "./webhook";

const SECRET = "route-secret";
const REPO = "ski043/marshal-factory-demo";
const HEAD = "a".repeat(40);

function recordingTasks(): TaskStarter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    start: async (_task, _args, key) => {
      keys.push(key);
      return { runId: `run-${keys.length}` };
    },
    status: async () => "running",
    cancel: async () => "over",
  };
}

describeDb("POST /api/github/webhook", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
    await seedRepo(pg.db, RepoFullName.parse("ski043/marshal-factory-demo"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  function deps(over: Partial<WebhookDeps> = {}) {
    const tasks = recordingTasks();
    const deferred: Promise<void>[] = [];
    const d: WebhookDeps = { db: pg.db, tasks: async () => tasks, secret: async () => SECRET, afterResponse: (work) => void deferred.push(work()), log: () => {}, ...over };
    return { d, tasks, settled: () => Promise.all(deferred) };
  }

  const deliveries = () => pg.db.select().from(schema.events).where(like(schema.events.stream, "delivery:github:%"));

  async function prJob() {
    const key = `D-${randomUUID().slice(0, 8)}`;
    const id = jobId("dashboard", key);
    const turn = TurnId.parse(`turn_${randomUUID().replaceAll("-", "").slice(0, 24)}`);
    await pg.db.transaction(async (tx) => {
      await append(tx, jobStream(id), [{ type: jobClaimed, source: "test", payload: { key, title: "t", repo: REPO } }], { expectedVersion: 0 });
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: attemptStarted, source: "test", payload: {} }], { expectedVersion: 0 });
      await insertEvents(tx, attemptStream(id, AttemptNumber.parse(1)), [{ type: prOpened, source: "test", payload: { turn_id: turn, number: 11, url: `https://github.com/${REPO}/pull/11`, head_sha: HEAD } }]);
      await moveStage(tx, id, { stage: "pr", at: new Date(), eventId: reportMoveId(turn, 1) });
    });
    return id;
  }

  const checkCompleted = JSON.stringify({ action: "completed", check_run: { head_sha: HEAD, pull_requests: [] }, repository: { full_name: REPO, default_branch: "main" } });

  test("a bad signature is 401 and records nothing", async () => {
    const before = (await deliveries()).length;
    const logged: [string, Record<string, unknown>][] = [];
    const { d, tasks } = deps({ log: (msg, fields) => void logged.push([msg, fields]) });
    const response = await handleGitHubWebhook(webhookRequest("someone-else", "check_run", checkCompleted, { delivery: "guid-1" }), d);
    expect(response.status).toBe(401);
    expect(logged, "a secret mismatch shows in the logs, without the secret or the body").toEqual([["delivery refused", { status: 401, event: "check_run", delivery: "guid-1" }]]);
    expect((await deliveries()).length).toBe(before);
    expect(tasks.keys).toEqual([]);
  });

  test("a delivery answers 202 and kicks its jobs once per 5 s bucket after the response; its redelivery kicks nothing", async () => {
    const job = await prJob();
    const now = new Date(Math.floor(Date.now() / HINT_BUCKET_MS) * HINT_BUCKET_MS + 1_000);
    const { d, tasks, settled } = deps({ clock: () => now });
    const guid = randomUUID();
    const first = await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted, { delivery: guid }), d);
    await settled();
    expect(first.status).toBe(202);
    expect(tasks.keys).toEqual([`advanceJob:${job}:hint:${Math.floor(now.getTime() / HINT_BUCKET_MS)}`]);

    const again = deps({ clock: () => now });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted, { delivery: guid }), again.d)).status).toBe(202);
    await again.settled();
    expect(again.tasks.keys, "a redelivery hints nothing").toEqual([]);
    expect((await deliveries()).filter((e) => e.stream === `delivery:github:${guid}`)).toHaveLength(1);

    const burst = deps({ clock: () => new Date(now.getTime() + 2_000) });
    await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), burst.d);
    await burst.settled();
    expect(burst.tasks.keys, "another delivery in the same bucket repeats the key, so Render returns the first run").toContain(tasks.keys[0]!);
  });

  test("no stored secret is 503, and a body past the cap is 413 before anything is read", async () => {
    const { d } = deps({ secret: async () => null });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), d)).status).toBe(503);
    const huge = new Request("http://factory.test/api/github/webhook", { method: "POST", headers: { "content-length": String(11 * 1024 * 1024) }, body: "{}" });
    expect((await handleGitHubWebhook(huge, deps().d)).status).toBe(413);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (sent++ < 64 ? c.enqueue(chunk) : c.close()) });
    const unannounced = new Request("http://factory.test/api/github/webhook", { method: "POST", body: endless, duplex: "half" } as RequestInit);
    expect((await handleGitHubWebhook(unannounced, deps().d)).status, "a body with no length stops at the cap").toBe(413);
    expect(sent).toBeLessThan(16);
  });

  test("a lost kick still answers 202: the wake row the delivery wrote stays due", async () => {
    const job = await prJob();
    const failing: TaskStarter = { start: async () => Promise.reject(new Error("429")), status: async () => "unknown", cancel: async () => "not_found" };
    const { d, settled } = deps({ tasks: async () => failing });
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "check_run", checkCompleted), d)).status).toBe(202);
    await settled();
    expect((await dueWakes(pg.db, new Date(Date.now() + 1_000), 1_000)).map((w) => w.job)).toContain(job);
  });

  test("a repo removed from the App's installation is disabled, and nothing is kicked", async () => {
    const lost = RepoFullName.parse(`acme/lost-${randomUUID().slice(0, 8)}`);
    await seedRepo(pg.db, lost);
    const removed = JSON.stringify({
      action: "removed",
      installation: { id: 7 },
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [{ id: 1, name: lost.split("/")[1], full_name: lost, private: true }],
    });
    const { d, tasks, settled } = deps();
    expect((await handleGitHubWebhook(webhookRequest(SECRET, "installation_repositories", removed), d)).status).toBe(202);
    await settled();
    expect(await isEnabledRepo(pg.db, lost)).toBe(false);
    expect(await isEnabledRepo(pg.db, RepoFullName.parse(REPO)), "a repo the delivery does not name stays enabled").toBe(true);
    expect(tasks.keys).toEqual([]);
  });

  test("a push to main that touches the recipe or a warm key file, or whose files GitHub did not list, starts one recipe read for a registered repo", async () => {
    const push = (repo: string, after: string, extra: Record<string, unknown>) =>
      JSON.stringify({ ref: "refs/heads/main", after, repository: { full_name: repo, default_branch: "main" }, ...extra });
    const files = (...modified: string[]) => ({ commits: [{ added: [], modified, removed: [] }] });
    const reads = (keys: string[]) => keys.filter((key) => key.startsWith("syncRepo:"));
    const sha = (c: string) => c.repeat(40);
    const cases: [string, string, Record<string, unknown>, string[]][] = [
      [REPO, sha("1"), files(".factory/setup.json", "src/a.ts"), [`syncRepo:${REPO}:push:${sha("1")}`]],
      [REPO, sha("2"), { forced: true, ...files("src/a.ts") }, [`syncRepo:${REPO}:push:${sha("2")}`]],
      [REPO, sha("3"), files("src/a.ts"), []],
      ["acme/unregistered", sha("4"), files(".factory/setup.json"), []],
      [REPO, sha("5"), files("src/a.ts", "apps/web/bun.lock"), [`syncRepo:${REPO}:push:${sha("5")}`]],
    ];
    for (const [repo, after, extra, expected] of cases) {
      const { d, tasks, settled } = deps();
      expect((await handleGitHubWebhook(webhookRequest(SECRET, "push", push(repo, after, extra), { delivery: `push-${after}` }), d)).status).toBe(202);
      await settled();
      expect(reads(tasks.keys), `${repo} ${JSON.stringify(extra)}`).toEqual(expected);
    }

    const { d, tasks, settled } = deps();
    await handleGitHubWebhook(webhookRequest(SECRET, "push", push(REPO, sha("1"), files(".factory/setup.json")), { delivery: `push-${sha("1")}` }), d);
    await settled();
    expect(reads(tasks.keys), "a redelivery starts nothing").toEqual([]);
  });
});
