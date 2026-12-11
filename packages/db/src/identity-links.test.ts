import { actorOf } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { identitiesOf, linkIdentity, principalOfExternal, unlinkIdentity } from "./identity-links";
import { inviteMember, joinMember, removeMember } from "./members";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { accounts, identityLinks, members, ownerBinding, users } from "./schema";

const OWNER_ID = "owner1";
const OWNER = actorOf(OWNER_ID);
const T1 = "T1";
const slack = (externalId: string, displayName = "Octo", workspaceId = T1) => ({ provider: "slack" as const, externalId, workspaceId, displayName });
const linear = (externalId: string) => ({ provider: "linear" as const, externalId, workspaceId: "org-1", displayName: "Octo" });
const unique = (prefix: string) => `${prefix}-${randomUUID()}`;

describeDb("identity links on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  async function newUser(githubLogin?: string): Promise<string> {
    const id = unique("user");
    await pg.db.insert(users).values({ id, name: id, email: `${id}@example.test`, githubLogin: githubLogin ?? id });
    return id;
  }

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await pg.db.insert(users).values({ id: OWNER_ID, name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(accounts).values({ id: "acc-owner", userId: OWNER_ID, providerId: "github", accountId: "583231" });
    await pg.db.insert(ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("a first link binds, a second one for the provider replaces it, and the same account again is a relink", async () => {
    const [old, current] = [unique("U-OLD"), unique("U-OWNER")];
    expect(await linkIdentity(pg.db, OWNER_ID, slack(old))).toEqual({ kind: "linked" });
    expect(await linkIdentity(pg.db, OWNER_ID, slack(current, "Octo Cat"))).toEqual({ kind: "relinked" });
    expect(await linkIdentity(pg.db, OWNER_ID, slack(current, "Octo Cat"))).toEqual({ kind: "relinked" });
    expect(await identitiesOf(pg.db, OWNER_ID)).toMatchObject([{ provider: "slack", externalId: current, workspaceId: T1, displayName: "Octo Cat" }]);
    expect(await principalOfExternal(pg.db, "slack", old, T1), "the replaced account acts as no one").toBeNull();
    expect(await principalOfExternal(pg.db, "slack", current, T1)).toEqual({ id: OWNER_ID, actor: OWNER, login: "octocat", role: "owner" });
    await unlinkIdentity(pg.db, OWNER_ID, "slack");
  });

  test("a link resolves only in the workspace it was proved in", async () => {
    const externalId = unique("U-OWNER");
    await linkIdentity(pg.db, OWNER_ID, slack(externalId));
    expect(await principalOfExternal(pg.db, "slack", externalId, T1)).toMatchObject({ id: OWNER_ID });
    expect(await principalOfExternal(pg.db, "slack", externalId, "T2"), "the factory now connects another team").toBeNull();
    await unlinkIdentity(pg.db, OWNER_ID, "slack");
  });

  test("an account linked to another user moves to the user who proved it, and says from whom", async () => {
    const [stray, mona, other] = [await newUser(), await newUser(), await newUser()];
    const shared = unique("U-SHARED");
    await linkIdentity(pg.db, stray, slack(shared));
    expect(await linkIdentity(pg.db, other, linear(shared))).toEqual({ kind: "linked" });
    expect(await linkIdentity(pg.db, mona, slack(shared, "Mona"))).toEqual({ kind: "moved", from: stray });
    expect(await identitiesOf(pg.db, stray)).toEqual([]);
    expect((await identitiesOf(pg.db, other)).map((l) => [l.provider, l.externalId]), "a Linear id with the same text is another account").toEqual([["linear", shared]]);
  });

  test("a move also replaces the mover's own earlier link for the provider", async () => {
    const [holder, mover] = [await newUser(), await newUser()];
    const [held, moversOld] = [unique("U-HELD"), unique("U-OLD")];
    await linkIdentity(pg.db, holder, slack(held));
    await linkIdentity(pg.db, mover, slack(moversOld));
    expect(await linkIdentity(pg.db, mover, slack(held))).toEqual({ kind: "moved", from: holder });
    expect((await identitiesOf(pg.db, mover)).map((l) => l.externalId)).toEqual([held]);
    expect(await identitiesOf(pg.db, holder)).toEqual([]);
    expect(await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, moversOld))).toEqual([]);
  });

  test("two users racing for the same new account: one links it, the other moves it from them", async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await newUser(), await newUser()];
      const externalId = unique("U-RACE");
      const results = await Promise.all([linkIdentity(pg.db, a, slack(externalId)), linkIdentity(pg.db, b, slack(externalId))]);
      const [winner] = await pg.db.select({ userId: identityLinks.userId }).from(identityLinks).where(eq(identityLinks.externalId, externalId));
      const first = winner!.userId === a ? b : a;
      expect(results.map((r) => r.kind).sort(), `round ${round}`).toEqual(["linked", "moved"]);
      expect(results.find((r) => r.kind === "moved"), `round ${round}`).toEqual({ kind: "moved", from: first });
    }
  });

  test("two users swapping accounts at once both finish, with no deadlock", async () => {
    for (let round = 0; round < 20; round++) {
      const [a, b] = [await newUser(), await newUser()];
      const [x, y] = [unique("U-X"), unique("U-Y")];
      await linkIdentity(pg.db, a, slack(x));
      await linkIdentity(pg.db, b, slack(y));
      const results = await Promise.all([linkIdentity(pg.db, a, slack(y)), linkIdentity(pg.db, b, slack(x))]);
      expect(results.map((r) => r.kind).sort(), `round ${round}: the second finds its account already freed by the first`).toEqual(["linked", "moved"]);
      expect([(await identitiesOf(pg.db, a)).map((l) => l.externalId), (await identitiesOf(pg.db, b)).map((l) => l.externalId)], `round ${round}`).toEqual([[y], [x]]);
    }
  });

  test("linking for a user who does not exist throws and writes nothing", async () => {
    const externalId = unique("U-GHOST");
    await expect(linkIdentity(pg.db, "no-such-user", slack(externalId))).rejects.toThrow("no user no-such-user");
    expect(await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, externalId))).toEqual([]);
  });

  test("the table refuses a provider outside linear and slack", async () => {
    const user = await newUser();
    const insert = pg.db.execute(sql`insert into identity_links (provider, external_id, workspace_id, user_id, display_name) values ('github', 'x', 'w', ${user}, 'n')`);
    expect(await insert.then(() => null, (error: Error) => String(error.cause ?? error))).toContain("identity_links_provider");
  });

  test("a member's link acts as the member only while the seat is active, and a re-invite restores it with no write to the link", async () => {
    const mona = await newUser("monalisa");
    await pg.db.insert(accounts).values({ id: unique("acc"), userId: mona, providerId: "github", accountId: "583999" });
    const externalId = unique("U-MONA");
    await linkIdentity(pg.db, mona, slack(externalId, "Mona"));
    expect(await principalOfExternal(pg.db, "slack", externalId, T1), "no seat yet").toBeNull();
    expect((await inviteMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() })).kind).toBe("invited");
    expect(await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 })).toBe("joined");
    const member = { id: mona, actor: actorOf(mona), login: "monalisa", role: "member" as const };
    expect(await principalOfExternal(pg.db, "slack", externalId, T1)).toEqual(member);

    const [before] = await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, externalId));
    await removeMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), now: new Date() });
    expect(await principalOfExternal(pg.db, "slack", externalId, T1), "removed").toBeNull();

    const reinvited = await inviteMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
    expect(reinvited.kind).toBe("invited");
    const [{ version }] = (await pg.db.select({ version: members.version }).from(members).where(eq(members.login, "monalisa"))) as [{ version: number }];
    expect(await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: version })).toBe("joined");
    expect(await principalOfExternal(pg.db, "slack", externalId, T1)).toEqual(member);
    const [after] = await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, externalId));
    expect(after).toEqual(before);
  });

  test("a link of a user with no GitHub account, or an unknown account, is no one", async () => {
    const stray = await newUser();
    const externalId = unique("U-STRAY");
    await linkIdentity(pg.db, stray, slack(externalId));
    expect(await principalOfExternal(pg.db, "slack", externalId, T1)).toBeNull();
    expect(await principalOfExternal(pg.db, "slack", unique("U-NOBODY"), T1)).toBeNull();
    const owners = unique("U-OWNER");
    await linkIdentity(pg.db, OWNER_ID, slack(owners));
    expect(await principalOfExternal(pg.db, "linear", owners, T1), "the provider is part of the identity").toBeNull();
    await unlinkIdentity(pg.db, OWNER_ID, "slack");
  });

  test("unlinking removes only the caller's own link, and deleting the user deletes their links", async () => {
    const [mona, other] = [await newUser(), await newUser()];
    const [mine, theirs] = [unique("U-MINE"), unique("U-THEIRS")];
    await linkIdentity(pg.db, mona, slack(mine));
    await linkIdentity(pg.db, other, slack(theirs));
    expect(await unlinkIdentity(pg.db, mona, "slack")).toBe(true);
    expect(await unlinkIdentity(pg.db, mona, "slack")).toBe(false);
    expect(await unlinkIdentity(pg.db, mona, "linear")).toBe(false);
    expect((await identitiesOf(pg.db, other)).map((l) => l.externalId)).toEqual([theirs]);
    await pg.db.delete(users).where(eq(users.id, other));
    expect(await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, theirs))).toEqual([]);
  });
});
