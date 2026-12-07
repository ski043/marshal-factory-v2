import { type Actor, actorOf, AttemptNumber, CommandId, decideSignIn, type GitHubAccount, type JobId, RepoFullName } from "@factory/core";
import { commandRequested } from "@factory/events";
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
import { accounts, jobs, passkeys, sessions, users } from "./schema";
import { insertEvents } from "./store";
import { attemptStream, jobStream, memberStream } from "./streams";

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
  const remove = (login: string, requestId = randomUUID()) => removeMember(pg.db, { login, by: OWNER, requestId, now: new Date() });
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

  /** A joined member with a user, a GitHub account and a live session, as a sign-in leaves them. */
  const member = async () => {
    const account = fresh();
    const login = account.login.toLowerCase();
    await signIn(account, await tokenOf(account.login));
    const userId = `user-${account.id}`;
    await pg.db.insert(users).values({ id: userId, name: login, email: `${login}@example.test`, githubLogin: account.login });
    await pg.db.insert(accounts).values({ id: `acc-${account.id}`, userId, providerId: "github", accountId: account.id });
    await pg.db.insert(sessions).values({ id: `s-${account.id}`, token: `t-${account.id}`, userId, expiresAt: new Date(Date.now() + 60_000) });
    await pg.db.insert(passkeys).values({ id: `pk-${account.id}`, publicKey: "key", userId, credentialID: `cred-${account.id}`, counter: 0, deviceType: "singleDevice", backedUp: false });
    return { account, login, userId, me: { actor: actorOf(userId), role: "member" } as const };
  };
  const claim = async () => started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT)).job;
  const driverOf = async (job: JobId) => (await pg.db.select({ driver: jobs.driver }).from(jobs).where(eq(jobs.id, job)))[0]?.driver;
  const takeOver = (me: Actor, job: JobId) => recordIntent(pg.db, me, job, { kind: "take_over", displaces: null, requestId: randomUUID() });

  test("removing a member ends their sessions, deletes their passkeys and hands back every job they drive in the same transaction", async () => {
    const { login, userId, me } = await member();
    const jobsHeld = [await claim(), await claim()];
    for (const job of jobsHeld) expect(await takeOver(me, job)).toMatchObject({ ok: true });

    const requestId = randomUUID();
    expect(await remove(login, requestId)).toEqual({ kind: "removed", login, was: "member", handedBack: [...jobsHeld].sort() });
    expect(await pg.db.select().from(sessions).where(eq(sessions.userId, userId))).toEqual([]);
    expect(await pg.db.select().from(passkeys).where(eq(passkeys.userId, userId))).toEqual([]);
    for (const job of jobsHeld) {
      expect(await driverOf(job)).toBeNull();
      const changes = (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "driver.changed").map((e) => e.payload);
      expect(changes.at(-1)).toMatchObject({ how: "force", driver: null, previous: me.actor, by: OWNER });
    }
    const [removed] = (await readStream(pg.db, memberStream(login))).filter((e) => e.type === "member.removed");
    const [handBack] = (await readStream(pg.db, jobStream(jobsHeld[0]!))).filter((e) => e.type === "driver.changed").slice(-1);
    expect(handBack!.createdAt, "now() is the transaction's start, so equal stamps mean one commit").toEqual(removed!.createdAt);

    expect(await remove(login, requestId)).toEqual({ kind: "removed", login, was: "removed", handedBack: [] });
    expect(await remove(login)).toEqual({ kind: "removed", login, was: "removed", handedBack: [] });
    expect(await typesOf(login)).toEqual(["member.invited", "member.joined", "member.removed"]);
    expect(await remove("never-invited")).toEqual({ kind: "refused", reason: "not_invited" });

    await tokenOf(login);
    for (const job of jobsHeld) expect(await driverOf(job), "a re-invite finds no job left held").toBeNull();
    expect(await takeOver(me, jobsHeld[0]!), "a removed member cannot take a job back").toEqual({ ok: false, refusal: "role" });
  });

  test("a removal hands back a job while the member's command still runs, and the steer names that command", async () => {
    const { login, me } = await member();
    const job = await claim();
    expect(await takeOver(me, job)).toMatchObject({ ok: true });
    const id = CommandId.parse(`cmd_${"c".repeat(24)}`);
    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(job, AttemptNumber.parse(1)), [{ type: commandRequested, source: "web", payload: { id, text: "bun run codegen", by: me.actor, request_id: randomUUID() } }]));
    expect(await recordIntent(pg.db, { actor: OWNER, role: "owner" }, job, { kind: "hand_back", note: null, requestId: randomUUID() }), "the owner's own hand back waits for the command").toEqual({ ok: false, refusal: "command_open" });

    expect(await remove(login)).toMatchObject({ kind: "removed", handedBack: [job] });
    expect(await driverOf(job)).toBeNull();
    const [steer] = (await readStream(pg.db, jobStream(job))).filter((e) => e.type === "control.requested").map((e) => e.payload as { kind: string; text: string });
    expect(steer?.kind).toBe("steer");
    expect(steer?.text).toContain("bun run codegen");
    expect(steer?.text).toContain("still running");
  });

  test("a take over racing the member's removal never leaves the removed member driving", async () => {
    for (let round = 0; round < 6; round++) {
      const { login, me } = await member();
      const job = await claim();
      const [taken] = await Promise.all([takeOver(me, job), remove(login)]);
      expect(await driverOf(job), `round ${round}: the take over was ${JSON.stringify(taken)}`).toBeNull();
      if (!taken.ok) expect(taken).toEqual({ ok: false, refusal: "role" });
    }
  });

  test("a double-submitted invite shows a link only for the token it stored", async () => {
    for (let round = 0; round < 6; round++) {
      const account = fresh();
      const requestId = randomUUID();
      const results = await Promise.all([invite(account.login, requestId), invite(account.login, requestId)]);
      const shown = results.filter((r) => r.kind === "invited");
      expect(shown, `round ${round}: ${JSON.stringify(results.map((r) => r.kind))}`).toHaveLength(1);
      expect(results.filter((r) => r.kind === "repeated")).toHaveLength(1);
      expect(await signIn(account, shown[0]!.token)).toBe("joined");
    }
  });

  test("the members table is a fold of the seat streams", async () => {
    expect((await listMembers(pg.db)).length).toBeGreaterThan(0);
    const check = await membersCheck();
    expect(check.rows).toBe((await listMembers(pg.db)).length);
    expect(check.differing).toEqual({});
  });
});
