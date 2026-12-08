import { ingestKey, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, recentDeliveries } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeLinear, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { handleLinearWebhook, type LinearWebhookDeps } from "./webhook";

const SECRET = "linear-route-secret";

function recordingTasks(): TaskStarter & { started: { task: string; args: unknown[]; key: string }[] } {
  const started: { task: string; args: unknown[]; key: string }[] = [];
  return {
    started,
    start: async (task, args, key) => {
      started.push({ task, args, key });
      return { runId: `run-${started.length}` };
    },
    status: async () => "running",
    cancel: async () => "over",
  };
}

describeDb("POST /api/linear/webhook", () => {
  let database: TestDatabase;
  let pg: Database;
  const linear = new FakeLinear();
  const alice = linear.addUser("Alice Member");

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 3);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  async function post(payload: Record<string, unknown>, over: { delivery?: string; secret?: string; organizationId?: string | null; connected?: boolean } = {}) {
    const tasks = recordingTasks();
    const later: (() => Promise<void>)[] = [];
    const { headers, body } = linear.sign(payload, over.delivery ?? crypto.randomUUID(), over.secret ?? SECRET);
    const deps: LinearWebhookDeps = {
      db: pg.db,
      tasks: async () => tasks,
      inbound: async () => (over.connected === false ? null : { secret: SECRET, organizationId: over.organizationId === undefined ? linear.organization.id : over.organizationId }),
      afterResponse: (work) => void later.push(work),
      log: () => {},
    };
    const response = await handleLinearWebhook(new Request("https://factory.test/api/linear/webhook", { method: "POST", headers, body }), deps);
    for (const work of later) await work();
    return { status: response.status, started: tasks.started };
  }

  const labeled = () => {
    const issue = linear.seedIssue();
    return linear.issueDelivery(issue.id, "update", alice, linear.label(issue.id, "factory", alice).updatedFrom);
  };

  test("a signed label delivery is recorded and starts one ingestSource run keyed by its delivery id", async () => {
    const { status, started } = await post(labeled(), { delivery: "d-file" });
    expect(status).toBe(200);
    expect(started).toEqual([{ task: "ingestSource", args: [expect.objectContaining({ delivery: "d-file", event: expect.objectContaining({ kind: "file" }) })], key: ingestKey("linear", "d-file") }]);
    expect((await recentDeliveries(pg.db, "linear", 10)).find((d) => d.id === "d-file")).toMatchObject({ event: "Issue.update", verdict: expect.stringMatching(/^filing /) });
  });

  test("Linear's redelivery of the same delivery id starts nothing more", async () => {
    const payload = labeled();
    expect((await post(payload, { delivery: "d-dup" })).started).toHaveLength(1);
    const again = await post(payload, { delivery: "d-dup" });
    expect(again.status).toBe(200);
    expect(again.started).toEqual([]);
  });

  test("a bad signature or a stale timestamp is refused and records nothing", async () => {
    expect(await post(labeled(), { delivery: "d-forged", secret: "not-the-secret" })).toEqual({ status: 401, started: [] });
    expect(await post({ ...labeled(), webhookTimestamp: Date.now() - 120_000 }, { delivery: "d-stale" })).toEqual({ status: 401, started: [] });
    expect((await recentDeliveries(pg.db, "linear", 50)).map((d) => d.id)).not.toEqual(expect.arrayContaining(["d-forged"]));
    expect((await recentDeliveries(pg.db, "linear", 50)).map((d) => d.id)).not.toEqual(expect.arrayContaining(["d-stale"]));
  });

  test("a delivery from another Linear workspace, or one that changes nothing the factory acts on, is answered and not recorded", async () => {
    expect(await post(labeled(), { delivery: "d-foreign", organizationId: crypto.randomUUID() })).toEqual({ status: 200, started: [] });
    const issue = linear.seedIssue();
    expect(await post(linear.issueDelivery(issue.id, "update", alice, { title: "Old" }), { delivery: "d-edit" })).toEqual({ status: 200, started: [] });
    const ids = (await recentDeliveries(pg.db, "linear", 50)).map((d) => d.id);
    expect(ids).not.toContain("d-foreign");
    expect(ids).not.toContain("d-edit");
  });

  test("with Linear not connected the route answers 503", async () => {
    expect(await post(labeled(), { connected: false })).toEqual({ status: 503, started: [] });
  });
});
