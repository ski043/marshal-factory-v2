import { actorOf } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { identitiesOf, linkIdentity, principalOfExternal, unlinkIdentity } from "./identity-links";
import { inviteMember, joinMember, removeMember } from "./members";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { accounts, identityLinks, members, ownerBinding, users } from "./schema";

const OWNER = actorOf("owner1");
const slack = (externalId: string, displayName = "Octo") => ({ provider: "slack" as const, externalId, workspaceId: "T1", displayName });

describeDb("identity links on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await pg.db.insert(users).values([
      { id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" },
      { id: "mona1", name: "Mona", email: "mona@example.test", githubLogin: "monalisa" },
      { id: "stray1", name: "Stray", email: "stray@example.test", githubLogin: "stray" },
    ]);
    await pg.db.insert(accounts).values([
      { id: "acc-owner", userId: "owner1", providerId: "github", accountId: "583231" },
      { id: "acc-mona", userId: "mona1", providerId: "github", accountId: "583999" },
    ]);
    await pg.db.insert(ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("a first link binds, a second one for the provider replaces it, and the same account again is a relink", async () => {
    expect(await linkIdentity(pg.db, "owner1", slack("U-OWNER-OLD"))).toEqual({ kind: "linked" });
    expect(await linkIdentity(pg.db, "owner1", slack("U-OWNER", "Octo Cat"))).toEqual({ kind: "relinked" });
    expect(await linkIdentity(pg.db, "owner1", slack("U-OWNER", "Octo Cat"))).toEqual({ kind: "relinked" });
    expect(await identitiesOf(pg.db, "owner1")).toMatchObject([{ provider: "slack", externalId: "U-OWNER", workspaceId: "T1", displayName: "Octo Cat" }]);
    expect(await principalOfExternal(pg.db, "slack", "U-OWNER-OLD"), "the replaced account acts as no one").toBeNull();
    expect(await principalOfExternal(pg.db, "slack", "U-OWNER")).toEqual({ id: "owner1", actor: OWNER, login: "octocat", role: "owner" });
  });

  test("an account linked to another user moves to the user who proved it, and says from whom", async () => {
    await linkIdentity(pg.db, "stray1", slack("U-SHARED"));
    expect(await linkIdentity(pg.db, "owner1", { ...slack("U-SHARED"), provider: "linear" })).toEqual({ kind: "linked" });
    expect(await linkIdentity(pg.db, "mona1", slack("U-SHARED", "Mona"))).toEqual({ kind: "moved", from: "stray1" });
    expect(await identitiesOf(pg.db, "stray1")).toEqual([]);
    expect((await identitiesOf(pg.db, "owner1")).map((l) => [l.provider, l.externalId]), "a Linear id with the same text is another account").toEqual([
      ["linear", "U-SHARED"],
      ["slack", "U-OWNER"],
    ]);
    await unlinkIdentity(pg.db, "mona1", "slack");
    await unlinkIdentity(pg.db, "owner1", "linear");
  });

  test("a member's link acts as the member only while the seat is active, and a re-invite restores it with no write to the link", async () => {
    await linkIdentity(pg.db, "mona1", slack("U-MONA", "Mona"));
    expect(await principalOfExternal(pg.db, "slack", "U-MONA"), "no seat yet").toBeNull();
    expect((await inviteMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() })).kind).toBe("invited");
    expect(await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: 1 })).toBe("joined");
    const member = { id: "mona1", actor: actorOf("mona1"), login: "monalisa", role: "member" as const };
    expect(await principalOfExternal(pg.db, "slack", "U-MONA")).toEqual(member);

    const [before] = await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, "U-MONA"));
    await removeMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), now: new Date() });
    expect(await principalOfExternal(pg.db, "slack", "U-MONA"), "removed").toBeNull();

    const reinvited = await inviteMember(pg.db, { login: "monalisa", by: OWNER, requestId: randomUUID(), ownerLogin: "octocat", now: new Date() });
    expect(reinvited.kind).toBe("invited");
    expect(await joinMember(pg.db, { login: "monalisa", githubId: "583999", githubLogin: "monalisa", atVersion: (await pg.db.select({ version: members.version }).from(members).where(eq(members.login, "monalisa")))[0]!.version })).toBe("joined");
    expect(await principalOfExternal(pg.db, "slack", "U-MONA")).toEqual(member);
    const [after] = await pg.db.select().from(identityLinks).where(eq(identityLinks.externalId, "U-MONA"));
    expect(after).toEqual(before);
  });

  test("a link of a user with no GitHub account, or an unknown account, is no one", async () => {
    await linkIdentity(pg.db, "stray1", slack("U-STRAY"));
    expect(await principalOfExternal(pg.db, "slack", "U-STRAY")).toBeNull();
    expect(await principalOfExternal(pg.db, "slack", "U-NOBODY")).toBeNull();
    expect(await principalOfExternal(pg.db, "linear", "U-OWNER"), "the provider is part of the identity").toBeNull();
  });

  test("unlinking removes only the caller's own link, and deleting the user deletes their links", async () => {
    expect(await unlinkIdentity(pg.db, "mona1", "slack")).toBe(true);
    expect(await unlinkIdentity(pg.db, "mona1", "slack")).toBe(false);
    expect(await principalOfExternal(pg.db, "slack", "U-MONA")).toBeNull();
    expect(await unlinkIdentity(pg.db, "mona1", "linear")).toBe(false);
    await pg.db.delete(users).where(eq(users.id, "stray1"));
    expect(await identitiesOf(pg.db, "stray1")).toEqual([]);
  });
});
