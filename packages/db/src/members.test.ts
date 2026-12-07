import { actorOf, decideSignIn, type GitHubAccount, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { recordIntent } from "./intents";
import { claimJob } from "./jobs";
import { hashInviteToken, inviteByToken, inviteMember, joinMember, listMembers, removeMember, seatFor } from "./members";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { checkRebuild } from "./projections";
import { readStream } from "./read";
import { seedRepo } from "./repos";
import { accounts, sessions, users } from "./schema";
import { memberStream } from "./streams";

describeDb("members on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  const OWNER = actorOf("owner1");
  let n = 0;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const fresh = (): GitHubAccount => ({ id: String(900000 + ++n), login: `Member-${n}` });
  const invite = (login: string, requestId = randomUUID()) => inviteMember(pg.db, { login, by: OWNER, requestId, ownerLogin: "octocat", now: new Date() });
  const remove = (login: string, requestId = randomUUID()) => removeMember(pg.db, { login, by: OWNER, requestId });
  const tokenOf = async (login: string) => {
    const invited = await invite(login);
    if (invited.kind !== "invited") throw new Error(`invite of ${login} was ${invited.kind}`);
    return invited.token;
  };
  /** What the sign-in shell does: decide on the seat as read, and record a join against the version it read. */
  const signIn = async (account: GitHubAccount, token: string | null) => {
    const seat = await seatFor(pg.db, account);
    const decision = decideSignIn({ account, ownerLogin: "octocat", pinnedOwnerId: undefined, binding: null, seat, presentedTokenHash: token && hashInviteToken(token), now: new Date() });
    if (decision.kind !== "join") return decision.kind === "refuse" ? decision.refusal.reason : decision.kind;
    return joinMember(pg.db, decision);
  };
  const typesOf = async (login: string) => (await readStream(pg.db, memberStream(login))).map((e) => e.type);
  const membersCheck = async () => (await checkRebuild(pg.db)).tables.find((t) => t.table === "members")!;

  test("an invite stores only the token's hash, admits its login once, and the token is dead after the join", async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    const token = await tokenOf(account.login);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await seatFor(pg.db, account)).toMatchObject({ state: "invited", login, tokenHash: hashInviteToken(token), version: 1 });
    expect(await inviteByToken(pg.db, token)).toMatchObject({ login });

    expect(await signIn({ ...account, login: "someone-else" }, token)).toBe("invite_invalid");
    expect(await signIn(account, "wrong-token")).toBe("invite_invalid");
    expect(await signIn(account, token)).toBe("joined");
    expect(await seatFor(pg.db, account)).toMatchObject({ state: "active", githubId: account.id, version: 2 });
    expect(await inviteByToken(pg.db, token)).toBeNull();
    expect(await signIn(account, null)).toBe("allow");
    expect(await signIn({ id: "1", login: account.login }, token), "another account on a reused login").toBe("invite_invalid");
  });

  test("two sign-ins through one link converge on one join", async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    await tokenOf(account.login);
    const join = { login, githubId: account.id, githubLogin: account.login, atVersion: 1 };
    expect(await Promise.all([joinMember(pg.db, join), joinMember(pg.db, join)])).toEqual(["joined", "joined"]);
    expect(await typesOf(login)).toEqual(["member.invited", "member.joined"]);

    const other = fresh();
    const token = await tokenOf(other.login);
    expect((await Promise.all([signIn(other, token), signIn(other, token)])).sort(), "a sign-in that reads the joined seat is simply admitted").toEqual(expect.arrayContaining(["joined"]));
    expect(await typesOf(other.login.toLowerCase())).toEqual(["member.invited", "member.joined"]);
  });

  test("a join and a revoke race on the stream version: exactly one wins, and the loser sees the winner's seat", async () => {
    for (let round = 0; round < 4; round++) {
      const account = fresh();
      const login = account.login.toLowerCase();
      const token = await tokenOf(account.login);
      const [joined, removed] = await Promise.all([signIn(account, token), remove(login)]);
      expect(removed).toMatchObject({ kind: "removed" });
      const types = await typesOf(login);
      if (joined === "joined") {
        expect(removed).toMatchObject({ was: "member" });
        expect(types).toEqual(["member.invited", "member.joined", "member.removed"]);
      } else {
        expect(joined).toBe("stale");
        expect(removed).toMatchObject({ was: "invited" });
        expect(types).toEqual(["member.invited", "member.removed"]);
        expect(await signIn(account, token), "the next try decides on the revoked seat").toBe("invite_invalid");
      }
      expect(await seatFor(pg.db, account)).toMatchObject({ state: "removed" });
    }
  });

  test("a join decided before a revoke is stale, not recorded", async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    const token = await tokenOf(account.login);
    const seat = await seatFor(pg.db, account);
    await remove(login);
    expect(await joinMember(pg.db, { login, githubId: account.id, githubLogin: account.login, atVersion: seat!.version })).toBe("stale");
    expect(await signIn(account, token)).toBe("invite_invalid");
  });

  test("a removed member can be invited again on the same stream; only the new link admits", async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    const first = await tokenOf(account.login);
    expect(await signIn(account, first)).toBe("joined");
    expect(await remove(login)).toMatchObject({ kind: "removed", was: "member" });
    expect(await signIn(account, null)).toBe("not_invited");
    const second = await tokenOf(login);
    expect(await signIn(account, first)).toBe("invite_invalid");
    expect(await signIn(account, second)).toBe("joined");
    expect(await typesOf(login)).toEqual(["member.invited", "member.joined", "member.removed", "member.invited", "member.joined"]);
    expect(await seatFor(pg.db, account)).toMatchObject({ state: "active", version: 5 });
  });

  test("a new link replaces an open invite's token", async () => {
    const account = fresh();
    const first = await tokenOf(account.login);
    const second = await tokenOf(account.login);
    expect(await signIn(account, first)).toBe("invite_invalid");
    expect(await signIn(account, second)).toBe("joined");
  });

  test("an invite refuses the owner, an active member and a malformed login, and a repeated request writes nothing", async () => {
    const account = fresh();
    expect(await invite("OctoCat")).toEqual({ kind: "refused", reason: "is_owner" });
    expect(await invite("not a login")).toEqual({ kind: "refused", reason: "bad_login" });
    await signIn(account, await tokenOf(account.login));
    expect(await invite(account.login)).toEqual({ kind: "refused", reason: "already_member" });
    const requestId = randomUUID();
    const other = fresh().login;
    expect((await invite(other, requestId)).kind).toBe("invited");
    expect(await invite(other, requestId)).toEqual({ kind: "repeated" });
    expect(await typesOf(other.toLowerCase())).toEqual(["member.invited"]);
  });

  test("removing a member ends their sessions and lists the jobs they drive; a repeat writes nothing and lists them again", async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    await signIn(account, await tokenOf(account.login));
    const userId = `user-${account.id}`;
    await pg.db.insert(users).values({ id: userId, name: login, email: `${login}@example.test`, githubLogin: account.login });
    await pg.db.insert(accounts).values({ id: `acc-${account.id}`, userId, providerId: "github", accountId: account.id });
    await pg.db.insert(sessions).values({ id: `s-${account.id}`, token: `t-${account.id}`, userId, expiresAt: new Date(Date.now() + 60_000) });
    const job = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT)).job;
    expect(await recordIntent(pg.db, { actor: actorOf(userId), role: "member" }, job, { kind: "take_over", displaces: null, requestId: randomUUID() })).toMatchObject({ ok: true });

    const requestId = randomUUID();
    expect(await remove(login, requestId)).toEqual({ kind: "removed", login, was: "member", drives: [job] });
    expect(await pg.db.select().from(sessions).where(eq(sessions.userId, userId))).toEqual([]);
    expect(await remove(login, requestId)).toEqual({ kind: "removed", login, was: "removed", drives: [job] });
    expect(await typesOf(login)).toEqual(["member.invited", "member.joined", "member.removed"]);
    expect(await remove("never-invited")).toEqual({ kind: "refused", reason: "not_invited" });
  });

  test("the members table is a fold of the seat streams", async () => {
    expect((await listMembers(pg.db)).length).toBeGreaterThan(0);
    const check = await membersCheck();
    expect(check.rows).toBe((await listMembers(pg.db)).length);
    expect(check.differing).toEqual({});
  });
});
