import { type Action, actorOf, type Principal, RepoFullName } from "@factory/core";
import { claimJob, createDatabase, type Database, inviteByToken, joinMember, readStream, recordIntent, jobStream, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, NO_LIMIT, started as startedJob, type TestDatabase } from "@factory/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as services from "../../../services";

const OWNER: Principal = { id: "owner1", actor: actorOf("owner1"), login: "octocat", role: "owner" };
const asked: Action[] = [];
const kicked: { name: string; args: unknown[] }[] = [];
let database: Database | undefined;

mock.module("../../../principal", () => ({
  requireCan: async (action: Action) => {
    asked.push(action);
    return { ...OWNER, sessionId: "s1" };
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
    start: async (name: string, args: unknown[]) => {
      kicked.push({ name, args });
      return { runId: "trn-1" };
    },
  }),
}));

process.env.FACTORY_OWNER_GITHUB_LOGIN = "octocat";
process.env.BETTER_AUTH_SECRET ??= "test-secret-at-least-thirty-two-characters";
process.env.GITHUB_CLIENT_ID ??= "id";
process.env.GITHUB_CLIENT_SECRET ??= "secret";
process.env.BETTER_AUTH_URL ??= "http://factory.test";

const { invite, remove } = await import("./actions");

const formOf = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
};

describeDb("the Members screen's actions", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 2);
    await seedRepo(database.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("invite asks for manage_members and returns a link whose token admits the login", async () => {
    asked.length = 0;
    const state = await invite({ kind: "idle" }, formOf({ login: "@Hubot", requestId: randomUUID() }));
    expect(asked).toEqual(["manage_members"]);
    if (state.kind !== "invited") throw new Error(`invite was ${JSON.stringify(state)}`);
    expect(state.login).toBe("hubot");
    expect(await inviteByToken(database!.db, state.path.split("/").at(-1)!)).toMatchObject({ login: "hubot" });
  });

  test.each([
    ["octocat", "That login is the owner's."],
    ["not a login", "That is not a GitHub login."],
  ])("invite refuses %p with a reason", async (login, message) => {
    expect(await invite({ kind: "idle" }, formOf({ login, requestId: randomUUID() }))).toEqual({ kind: "error", message: expect.stringContaining(message) });
  });

  test("removing a member hands back, as the owner, every job they drive", async () => {
    const db = database!.db;
    const state = await invite({ kind: "idle" }, formOf({ login: "mona", requestId: randomUUID() }));
    expect(state.kind).toBe("invited");
    expect(await joinMember(db, { login: "mona", githubId: "77", githubLogin: "mona", atVersion: 1 })).toBe("joined");
    await db.insert(schema.users).values({ id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "mona" });
    await db.insert(schema.accounts).values({ id: "acc-mona", userId: "mona1", providerId: "github", accountId: "77" });
    const job = startedJob(await claimJob(db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "mona" }, NO_LIMIT)).job;
    expect(await recordIntent(db, { actor: actorOf("mona1"), role: "member" }, job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });

    asked.length = 0;
    kicked.length = 0;
    expect(await remove({ kind: "idle" }, formOf({ login: "mona", requestId: randomUUID() }))).toEqual({ kind: "removed" });
    expect(asked).toEqual(["manage_members"]);
    expect((await db.select({ driver: schema.jobs.driver }).from(schema.jobs).where(eq(schema.jobs.id, job)))[0]).toEqual({ driver: null });
    const changes = (await readStream(db, jobStream(job))).filter((e) => e.type === "driver.changed").map((e) => e.payload);
    expect(changes.at(-1)).toMatchObject({ how: "force", driver: null, previous: actorOf("mona1"), by: OWNER.actor });
    expect(kicked, "the handed-back job is kicked").toEqual([{ name: "advanceJob", args: [{ job }] }]);
  });

  test("remove refuses a login with no seat", async () => {
    expect(await remove({ kind: "idle" }, formOf({ login: "nobody", requestId: randomUUID() }))).toEqual({ kind: "error", message: "That login has no seat." });
  });
});
