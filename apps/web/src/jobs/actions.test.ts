import { actorOf, RepoFullName, type RunStatus, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, saveConnection, schema, sealingKeysFrom, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import * as services from "../services";

const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
let database: Database | undefined;

const idle: TaskStarter = { start: async () => ({ runId: "trn-1" }), status: async (): Promise<RunStatus> => "running", cancel: async () => "canceled" as const };

mock.module("../owner", () => ({ requireOwner: async () => ({ id: "owner1", githubLogin: "octocat" }) }));
mock.module("../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => idle,
  demoRepo: () => RepoFullName.parse("ski043/marshal-factory-demo"),
}));

const { createJob } = await import("./actions");

const jobForm = (harness: string, model = "") => {
  const form = new FormData();
  form.set("submissionId", randomUUID());
  form.set("task", "Create hello.txt");
  form.set("harness", harness);
  form.set("model", model);
  return form;
};

const outcomeOf = async (pending: Promise<unknown>) => {
  try {
    return { state: await pending };
  } catch (thrown) {
    const digest = (thrown as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) throw thrown;
    return { redirect: digest.split(";")[2] };
  }
};

describeDb("the New job form's createJob action", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
    await seedRepo(database.db, RepoFullName.parse("ski043/marshal-factory-demo"));
  });
  beforeEach(async () => {
    await database!.db.delete(schema.connections);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  const jobs = async () => database!.db.select({ harness: schema.jobs.harness, model: schema.jobs.model }).from(schema.jobs);

  test("createJob refuses a model the harness does not list, and a harness with no connection", async () => {
    await saveConnection(database!.db, keys, "codex", { method: "api_key", apiKey: "sk-test-p4-5-000000000000" }, actorOf("owner1"));
    expect(await outcomeOf(createJob({ error: null }, jobForm("codex", "grok-4.6")))).toEqual({ state: { error: "That harness does not offer this model. Pick one from the list." } });
    expect(await outcomeOf(createJob({ error: null }, jobForm("grok")))).toEqual({ state: { error: "Grok Build is not connected. Connect it on the Connect page first." } });
    expect(await outcomeOf(createJob({ error: null }, jobForm("gemini")))).toEqual({ state: { error: "Pick a harness." } });
    expect(await jobs(), "nothing was claimed").toEqual([]);

    expect(await outcomeOf(createJob({ error: null }, jobForm("codex", "gpt-6.2-sol")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect(await outcomeOf(createJob({ error: null }, jobForm("claude")))).toMatchObject({ redirect: expect.stringMatching(/^\/jobs\//) });
    expect((await jobs()).sort((a, b) => a.harness.localeCompare(b.harness))).toEqual([
      { harness: "claude", model: null },
      { harness: "codex", model: "gpt-6.2-sol" },
    ]);
  });
});
