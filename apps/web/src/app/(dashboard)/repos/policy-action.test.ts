import { type Action, actorOf, can, DEFAULT_REPO_POLICY, RepoFullName, type Role } from "@factory/core";
import { claimJob, createDatabase, type Database, listRepos, repoStream, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { randomUUID } from "node:crypto";
import * as services from "../../../services";

let role: Role = "owner";
const asked: Action[] = [];
const kicked: string[] = [];
let database: Database | undefined;

mock.module("../../../principal", () => ({
  requireCan: async (action: Action) => {
    asked.push(action);
    if (!can(role, action)) notFound();
    return { id: "owner1", actor: actorOf("owner1"), login: "octocat", role, sessionId: "s1" };
  },
}));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => ({
    start: async (_task: string, _args: unknown[], key: string) => {
      kicked.push(key);
      return { runId: "trn-1" };
    },
  }),
}));

const { saveRepoPolicy } = await import("./policy-action");

const REPO = RepoFullName.parse("acme/policy");

const formOf = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries({ repo: REPO, requestId: randomUUID(), autonomy: "auto", maxRunning: "", defaultHarness: "", defaultModel: "", ...fields })) form.set(name, value);
  return form;
};

describeDb("the Repositories page's policy action", () => {
  let pg: TestDatabase;
  const facts = () => database!.db.select({ payload: schema.events.payload }).from(schema.events).where(eq(schema.events.stream, repoStream(REPO)));
  const policy = async () => (await listRepos(database!.db)).find((row) => row.fullName === REPO)?.policy;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
  });
  beforeEach(async () => {
    role = "owner";
    asked.length = 0;
    kicked.length = 0;
    await seedRepo(database!.db, REPO);
    await database!.db.update(schema.repos).set(DEFAULT_REPO_POLICY).where(eq(schema.repos.fullName, REPO));
    await database!.db.delete(schema.events).where(eq(schema.events.stream, repoStream(REPO)));
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("the owner's save asks for change_settings, writes the row and one fact, and kicks the job a raised cap frees", async () => {
    expect(await saveRepoPolicy({ kind: "idle" }, formOf({ maxRunning: "1" }))).toEqual({ kind: "saved" });
    const first = await claimJob(database!.db, { source: "dashboard", externalId: randomUUID(), task: "Take the slot", repo: REPO, claimedBy: "owner" }, 50);
    const held = await claimJob(database!.db, { source: "dashboard", externalId: randomUUID(), task: "Wait for repo A", repo: REPO, claimedBy: "owner" }, 50);
    expect([first.turn === null, held.turn === null]).toEqual([false, true]);

    const next = { autonomy: "trial", maxRunning: "2", defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: "on" };
    expect(await saveRepoPolicy({ kind: "idle" }, formOf(next))).toEqual({ kind: "saved" });
    expect(asked).toEqual(["change_settings", "change_settings"]);
    expect(await policy()).toEqual({ autonomy: "trial", maxRunning: 2, defaultHarness: "codex", defaultModel: "gpt-6.2-sol", requireBugbot: true });
    expect(await facts()).toHaveLength(2);
    expect(kicked.filter((key) => key.startsWith(`advanceJob:${held.job}:intent:`)), "the waiting job is kicked once the cap rises").toHaveLength(1);
  });

  test("a checked Bugbot toggle requires the review, and an unchecked one, which the form leaves out, lifts it", async () => {
    expect(await saveRepoPolicy({ kind: "idle" }, formOf({ requireBugbot: "on" }))).toEqual({ kind: "saved" });
    expect((await policy())?.requireBugbot).toBe(true);
    expect(await saveRepoPolicy({ kind: "idle" }, formOf({}))).toEqual({ kind: "saved" });
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect((await facts()).map((row) => (row.payload as { changes: unknown }).changes)).toEqual([{ require_bugbot: { from: false, to: true } }, { require_bugbot: { from: true, to: false } }]);
  });

  test("a resubmit of the same request writes nothing more, and a save that changes nothing says so", async () => {
    const form = formOf({ autonomy: "off" });
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toEqual({ kind: "saved" });
    expect(await saveRepoPolicy({ kind: "idle" }, form)).toEqual({ kind: "saved" });
    expect(await saveRepoPolicy({ kind: "idle" }, formOf({ autonomy: "off" }))).toEqual({ kind: "unchanged" });
    expect(await facts()).toHaveLength(1);
  });

  test.each([
    [{ defaultHarness: "claude", defaultModel: "gpt-6.2-sol" }, "That harness does not offer this model. Pick one from the list."],
    [{ maxRunning: "0" }, "At least one job must be able to run."],
    [{ maxRunning: "lots" }, "Enter a whole number of jobs."],
    [{ defaultHarness: "gemini" }, "Pick a harness."],
    [{ repo: "acme/unknown" }, "acme/unknown is not registered, so nothing changed."],
  ])("refuses %p with a reason and writes nothing", async (fields, message) => {
    expect(await saveRepoPolicy({ kind: "idle" }, formOf({ autonomy: "trial", ...fields }))).toEqual({ kind: "error", message });
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect(await facts()).toEqual([]);
  });

  test("a member is refused with a 404 before anything is read or written", async () => {
    role = "member";
    await expect(saveRepoPolicy({ kind: "idle" }, formOf({ autonomy: "off" }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    expect(asked).toEqual(["change_settings"]);
    expect(await policy()).toEqual(DEFAULT_REPO_POLICY);
    expect(await facts()).toEqual([]);
  });
});
