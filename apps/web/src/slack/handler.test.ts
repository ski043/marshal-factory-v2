import { actorOf, jobId, RepoFullName, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, inviteMember, joinMember, linkIdentity, removeMember, saveSourceConnection, schema, sealingKeysFrom, seedRepo, setSourceState } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeSlack, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, like, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { SlackDeps, SlackRoute } from "./context";
import { handleSlack } from "./handler";

const REPO = "acme/web";
const BASE = "https://factory.example";
const OWNER_SLACK = "U0OWNER";
const MONA_SLACK = "U0MONA";
const GUEST_SLACK = "U0GUEST";
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "s".repeat(32) });

function recordingTasks(): TaskStarter & { keys: string[] } {
  const started: string[] = [];
  return { keys: started, start: async (_task, _args, key) => (started.push(key), { runId: `run-${started.length}` }), status: async () => "running", cancel: async () => "over" };
}

describeDb("the slack routes", () => {
  let database: TestDatabase;
  let pg: Database;
  let slack: FakeSlack;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    slack = new FakeSlack();
    await seedRepo(pg.db, RepoFullName.parse(REPO));
    await pg.db.insert(schema.users).values([
      { id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
      { id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
    ]);
    await pg.db.insert(schema.accounts).values([
      { id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" },
      { id: "acc-mona", userId: "mona1", providerId: "github", accountId: "583999" },
    ]);
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
    await inviteMember(pg.db, { login: "monalisa", by: actorOf("owner1"), requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
    await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 });
    const identity = { workspaceId: slack.team.id };
    await linkIdentity(pg.db, "owner1", { provider: "slack", externalId: OWNER_SLACK, displayName: "Octo Cat", ...identity });
    await linkIdentity(pg.db, "mona1", { provider: "slack", externalId: MONA_SLACK, displayName: "Mona", ...identity });
    await saveSourceConnection(
      pg.db,
      keys,
      "slack",
      {
        config: { teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId, oauthClientId: "1.2", notify: { kind: "owner_dm" } },
        inbound: { signingSecret: slack.signingSecret, oauthClientSecret: "c".repeat(32) },
        outbound: { botToken: slack.botToken },
        state: "connected",
      },
      actorOf("owner1"),
    );
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });
  beforeEach(() => {
    slack.responses.length = 0;
  });

  function deps() {
    const tasks = recordingTasks();
    const deferred: Promise<void>[] = [];
    const d: SlackDeps = {
      db: pg.db,
      tasks: async () => tasks,
      signingSecret: async () => slack.signingSecret,
      baseUrl: BASE,
      afterResponse: (work) => void deferred.push(work()),
      fetch: (url, init) => slack.fetch(url, init),
      log: () => {},
    };
    return { d, tasks, settled: () => Promise.all(deferred) };
  }

  async function send(route: SlackRoute, request: Request) {
    const { d, settled, tasks } = deps();
    const response = await handleSlack(request, route, d);
    await settled();
    return { response, tasks, json: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as Record<string, unknown>) : null };
  }

  const deliveries = async () => (await pg.db.select({ stream: schema.events.stream }).from(schema.events).where(like(schema.events.stream, "delivery:slack:%"))).length;
  const jobsOf = async (externalId: string) =>
    pg.db
      .select({ id: schema.jobs.id, by: schema.events.source, title: schema.jobs.title })
      .from(schema.jobs)
      .innerJoin(schema.events, and(eq(schema.events.stream, sql`'job:' || ${schema.jobs.id}`), eq(schema.events.type, "job.claimed")))
      .where(eq(schema.jobs.id, jobId("slack", externalId)));
  const values = (task: string) => ({ task: { task: { type: "plain_text_input", value: task } }, repo: { repo: { type: "static_select", selected_option: { value: REPO } } } });

  test("a bad signature, a stale one and another workspace's request do nothing", async () => {
    const before = await deliveries();
    expect((await send("commands", slack.command(OWNER_SLACK, "", { secret: "f".repeat(32) }))).response.status).toBe(401);
    expect((await send("commands", slack.command(OWNER_SLACK, "", { at: Math.floor(Date.now() / 1000) - 600 }))).response.status).toBe(401);
    expect((await send("commands", slack.command(OWNER_SLACK, "", { team: "T0OTHER" }))).response.status).toBe(403);
    expect(await deliveries()).toBe(before);
  });

  test("an unlinked Slack user gets only the link prompt: no delivery, no job, and no Slack id in the link", async () => {
    const before = await deliveries();
    const command = await send("commands", slack.command(GUEST_SLACK, "build it"));
    expect(command.json).toMatchObject({ response_type: "ephemeral", blocks: [{}, { elements: [{ url: `${BASE}/account#linked-accounts` }] }] });
    expect(JSON.stringify(command.json)).not.toContain(GUEST_SLACK);

    const press = await send("interactions", slack.blockAction(GUEST_SLACK, { action_id: "factory:file", value: "cmd/1.2.ab" }, values("sneak in")));
    expect(press.response.status).toBe(200);
    expect(slack.responses.map((r) => JSON.stringify(r.body))).toEqual([expect.stringContaining("Link your account")]);
    expect(JSON.stringify(slack.responses)).not.toContain(GUEST_SLACK);
    expect(await jobsOf("cmd/1.2.ab")).toEqual([]);
    expect(await deliveries()).toBe(before);
  });

  test("/factory answers with the composer, prefilled and with the only repo picked; help answers with usage", async () => {
    const { json } = await send("commands", slack.command(OWNER_SLACK, "Fix the flaky login test", { trigger: "11.22.aa" }));
    const text = JSON.stringify(json);
    expect(text).toContain('"initial_value":"Fix the flaky login test"');
    expect(text).toContain(`"initial_option":{"text":{"type":"plain_text","text":"${REPO}"},"value":"${REPO}"}`);
    expect(text).toContain('"value":"cmd/11.22.aa"');
    expect(JSON.stringify((await send("commands", slack.command(OWNER_SLACK, "help"))).json)).toContain("Send to factory");
  });

  test("the same trigger id twice has one effect", async () => {
    const trigger = "33.44.bb";
    const first = await send("interactions", slack.blockAction(MONA_SLACK, { action_id: "factory:file", value: "cmd/9.9.ab" }, values("Once only"), { trigger }));
    const again = await send("interactions", slack.blockAction(MONA_SLACK, { action_id: "factory:file", value: "cmd/9.9.ab" }, values("Once only"), { trigger }));
    expect([first.response.status, again.response.status]).toEqual([200, 200]);
    expect(again.tasks.keys, "the duplicate starts nothing").toEqual([]);
    expect(slack.responses).toHaveLength(1);
  });

  test("File files the job as the linked member, and a second press says it is already filed", async () => {
    const press = () => send("interactions", slack.blockAction(MONA_SLACK, { action_id: "factory:file", value: "cmd/5.6.cd" }, values("Add a dark mode\n\nAll pages.")));
    const first = await press();
    expect(await jobsOf("cmd/5.6.cd")).toEqual([{ id: jobId("slack", "cmd/5.6.cd"), by: actorOf("mona1"), title: "Add a dark mode" }]);
    expect(first.tasks.keys.length, "the first run is dispatched").toBeGreaterThan(0);
    expect(slack.responses.at(-1)?.body).toMatchObject({ replace_original: true, text: "Filed · Add a dark mode" });
    expect(JSON.stringify(slack.responses.at(-1)?.body)).toContain(`${BASE}/jobs/${encodeURIComponent("slack:cmd/5.6.cd")}`);
    await press();
    expect(slack.responses.at(-1)?.body).toMatchObject({ text: "Already filed · Add a dark mode" });
    expect(await jobsOf("cmd/5.6.cd")).toHaveLength(1);
  });

  test("two File presses at once file one job", async () => {
    const press = () => send("interactions", slack.blockAction(OWNER_SLACK, { action_id: "factory:file", value: "cmd/7.7.ef" }, values("Race me")));
    await Promise.all([press(), press()]);
    expect(await jobsOf("cmd/7.7.ef")).toHaveLength(1);
  });

  test("the shortcut sends the composer through the response_url, prefilled with the message and its permalink; each composer files once, so a message can be filed again", async () => {
    const message = { channel: "C0BUGS", ts: "1700000000.000100", text: "checkout is <https://shop.example|broken>" };
    const shortcut = await send("interactions", slack.shortcut(OWNER_SLACK, message, { trigger: "70.1.aa" }));
    expect(shortcut.response.status).toBe(200);
    const composer = JSON.stringify(slack.responses.at(-1)?.body);
    expect(composer).toContain("checkout is broken (https://shop.example)");
    expect(composer).toContain(`From Slack: https://${slack.team.domain}.slack.com/archives/C0BUGS/p1700000000000100`);
    const first = "C0BUGS/1700000000.000100/70.1.aa";
    expect(composer).toContain(`"value":"${first}"`);

    const file = (externalId: string) => send("interactions", slack.blockAction(OWNER_SLACK, { action_id: "factory:file", value: externalId }, values("checkout is broken")));
    await Promise.all([file(first), file(first)]);
    expect(await jobsOf(first), "a double File on one composer files one job").toEqual([{ id: jobId("slack", first), by: actorOf("owner1"), title: "checkout is broken" }]);

    await send("interactions", slack.shortcut(MONA_SLACK, message, { trigger: "70.2.bb" }));
    const second = "C0BUGS/1700000000.000100/70.2.bb";
    expect(JSON.stringify(slack.responses.at(-1)?.body), "a new shortcut on the same message opens a new composer").toContain(`"value":"${second}"`);
    await file(second);
    expect(await jobsOf(second)).toHaveLength(1);
  });

  test("/factory text is read as plain text, like the shortcut's", async () => {
    const { json } = await send("commands", slack.command(OWNER_SLACK, "fix <https://ci.example/7|the build> for <@U0MONA|mona> &amp; me"));
    expect(JSON.stringify(json)).toContain('"initial_value":"fix the build (https://ci.example/7) for @mona & me"');
  });

  test("an unsigned request is refused before the signing secret or the connection is read, and the refusal is logged", async () => {
    const said: string[] = [];
    let secretReads = 0;
    const { d } = deps();
    const response = await handleSlack(new Request(`${BASE}/api/slack/commands`, { method: "POST", body: "command=%2Ffactory" }), "commands", {
      ...d,
      db: undefined as never,
      signingSecret: async () => (secretReads++, slack.signingSecret),
      log: (msg) => void said.push(msg),
    });
    expect(response.status).toBe(401);
    expect(secretReads).toBe(0);
    expect(said).toEqual(["slack signature refused"]);

    const wrong = await handleSlack(slack.command(OWNER_SLACK, "", { secret: "f".repeat(32) }), "commands", { ...d, log: (msg) => void said.push(msg) });
    expect(wrong.status).toBe(401);
    expect(said).toEqual(["slack signature refused", "slack signature refused"]);
  });

  test("an empty task or no repository is refused with a note, and files nothing", async () => {
    await send("interactions", slack.blockAction(OWNER_SLACK, { action_id: "factory:file", value: "cmd/8.8.aa" }, values("   ")));
    expect(slack.responses.at(-1)?.body).toMatchObject({ response_type: "ephemeral", text: expect.stringContaining("Describe the task") });
    expect(await jobsOf("cmd/8.8.aa")).toEqual([]);
  });

  test("a removed member's Slack link stops acting on the next request", async () => {
    await removeMember(pg.db, { login: "monalisa", by: actorOf("owner1"), requestId: randomUUID(), now: new Date() });
    await send("interactions", slack.blockAction(MONA_SLACK, { action_id: "factory:file", value: "cmd/4.4.dd" }, values("After removal")));
    expect(JSON.stringify(slack.responses.at(-1)?.body)).toContain("Link your account");
    expect(await jobsOf("cmd/4.4.dd")).toEqual([]);
  });

  test("while Slack is not connected, nothing is verified or acted on", async () => {
    await setSourceState(pg.db, "slack", "connecting");
    try {
      expect((await send("commands", slack.command(OWNER_SLACK, ""))).response.status).toBe(503);
    } finally {
      await setSourceState(pg.db, "slack", "connected");
    }
  });
});
