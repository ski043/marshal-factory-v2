import { createHash, randomBytes } from "node:crypto";
import { type ActorId, actorOf, decideSeatChange, type GitHubAccount, INVITE_TTL_MS, JobId, normalizeLogin, type Seat, type SeatDecisions } from "@factory/core";
import { memberInvited, memberJoined, memberRemoved } from "@factory/events";
import { and, eq, inArray } from "drizzle-orm";
import type { Db, Queryable, Tx } from "./pool";
import { accounts, events, jobs, members, passkeys, sessions } from "./schema";
import { handBackFrom } from "./intents";
import { insertEvents, VersionConflict, withRetries } from "./store";
import { memberStream } from "./streams";

const SOURCE = "web";

export const hashInviteToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** 32 random bytes in base64url. */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const invitePath = (token: string): string => `/sign-in/invite/${token}`;

type MemberRecord = typeof members.$inferSelect;

function seatOf(row: MemberRecord): Seat {
  const { login, version } = row;
  switch (row.state) {
    case "invited":
      if (row.tokenHash === null || row.expiresAt === null) throw new Error(`members row ${login} is invited without a token`);
      return { state: "invited", login, tokenHash: row.tokenHash, expiresAt: row.expiresAt, version };
    case "active":
      if (row.githubId === null) throw new Error(`members row ${login} is active without a GitHub account`);
      return { state: "active", login, githubId: row.githubId, githubLogin: row.githubLogin ?? login, version };
    case "removed":
      return { state: "removed", login, version };
  }
}

async function seatOfLogin(db: Queryable, login: string): Promise<Seat | null> {
  const [row] = await db.select().from(members).where(eq(members.login, login));
  return row ? seatOf(row) : null;
}

/**
 * Every write to a seat locks its members row before it appends, so a write and the projection update of a concurrent one
 * never wait on each other in opposite orders.
 */
const lockSeat = async (tx: Tx, login: string) => (await tx.select().from(members).where(eq(members.login, login)).for("update"))[0];

/** The seat a GitHub account signs in on: the active seat holding its id, else the seat named by its login. */
export async function seatFor(db: Queryable, account: GitHubAccount): Promise<Seat | null> {
  const [held] = await db.select().from(members).where(and(eq(members.githubId, account.id), eq(members.state, "active")));
  if (held) return seatOf(held);
  const login = normalizeLogin(account.login);
  return login === null ? null : seatOfLogin(db, login);
}

export type MemberRow = Pick<MemberRecord, "login" | "state" | "githubLogin" | "invitedBy" | "invitedAt" | "joinedAt" | "removedAt" | "expiresAt">;

export async function listMembers(db: Queryable): Promise<MemberRow[]> {
  return db
    .select({
      login: members.login,
      state: members.state,
      githubLogin: members.githubLogin,
      invitedBy: members.invitedBy,
      invitedAt: members.invitedAt,
      joinedAt: members.joinedAt,
      removedAt: members.removedAt,
      expiresAt: members.expiresAt,
    })
    .from(members)
    .orderBy(members.login);
}

/** The login an invite link names and when it expires. An expired invite is returned too, so the landing page can say it expired; the join decision checks expiry itself. */
export async function inviteByToken(db: Queryable, token: string): Promise<{ login: string; expiresAt: Date } | null> {
  const [row] = await db
    .select({ login: members.login, expiresAt: members.expiresAt })
    .from(members)
    .where(and(eq(members.tokenHash, hashInviteToken(token)), eq(members.state, "invited")));
  return row?.expiresAt ? { login: row.login, expiresAt: row.expiresAt } : null;
}

const keyed = async (tx: Tx, key: string) => (await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key))).length > 0;

export type InviteResult =
  | { kind: "invited"; login: string; token: string; expiresAt: Date }
  | { kind: "repeated" }
  | { kind: "refused"; reason: "bad_login" | Extract<SeatDecisions["invite"], { kind: "refuse" }>["reason"] };

/** Invites a login, or gives an open or removed seat a new link. Only the token's hash is stored, so the token in the result is its one showing. */
export async function inviteMember(db: Db, input: { login: string; by: ActorId; requestId: string; ownerLogin: string | undefined; now: Date }): Promise<InviteResult> {
  const login = normalizeLogin(input.login);
  if (login === null) return { kind: "refused", reason: "bad_login" };
  const key = `member.invited:${login}:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<InviteResult> => {
      if (await keyed(tx, key)) return { kind: "repeated" };
      const row = await lockSeat(tx, login);
      const decision = decideSeatChange(row ? seatOf(row) : null, { kind: "invite", login, ownerLogin: input.ownerLogin }, input.now);
      if (decision.kind === "refuse") return { kind: "refused", reason: decision.reason };
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(input.now.getTime() + INVITE_TTL_MS);
      const payload = { login, token_hash: hashInviteToken(token), expires_at: expiresAt.toISOString(), by: input.by, request_id: input.requestId };
      const [appended] = await insertEvents(tx, memberStream(login), [{ type: memberInvited, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: decision.atVersion });
      return appended?.inserted ? { kind: "invited", login, token, expiresAt } : { kind: "repeated" };
    }),
  );
}

export type JoinRequest = { login: string; githubId: string; githubLogin: string; atVersion: number };

/**
 * Records a join that decideSignIn made against the seat at `atVersion`. Two sign-ins of one account through one link share
 * the key, so the second converges on the first. Anything else written to the seat since the decision makes it stale, and
 * the caller decides again on the fresh seat.
 */
export async function joinMember(db: Db, join: JoinRequest): Promise<"joined" | "stale"> {
  const payload = { login: join.login, github_id: join.githubId, github_login: join.githubLogin };
  const key = `member.joined:${join.login}@${join.atVersion}:${join.githubId}`;
  try {
    await db.transaction(async (tx) => {
      await lockSeat(tx, join.login);
      await insertEvents(tx, memberStream(join.login), [{ type: memberJoined, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: join.atVersion });
    });
    return "joined";
  } catch (error) {
    if (error instanceof VersionConflict) return "stale";
    throw error;
  }
}

export type RemoveResult = { kind: "removed"; login: string; was: "invited" | "member" | "removed"; handedBack: JobId[] } | { kind: "refused"; reason: "bad_login" | "not_invited" };

/**
 * Revokes an invite or removes a member. In the same transaction it ends that member's sessions and hands back, as `by`,
 * every job the member drives, so no removed member is left holding a job. A repeat writes the removal once and hands back
 * whatever the member still drives. `handedBack` names the jobs this call handed back, so the caller can kick them.
 */
export async function removeMember(db: Db, input: { login: string; by: ActorId; requestId: string; now: Date }): Promise<RemoveResult> {
  const login = normalizeLogin(input.login);
  if (login === null) return { kind: "refused", reason: "bad_login" };
  const key = `member.removed:${login}:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<RemoveResult> => {
      const row = await lockSeat(tx, login);
      const alreadyRemoved = await keyed(tx, key);
      const decision = alreadyRemoved ? ({ kind: "unchanged" } as const) : decideSeatChange(row ? seatOf(row) : null, { kind: "remove" }, input.now);
      if (decision.kind === "refuse") return { kind: "refused", reason: decision.reason };
      if (decision.kind === "remove") {
        const payload = { login, by: input.by, request_id: input.requestId, was: decision.was };
        await insertEvents(tx, memberStream(login), [{ type: memberRemoved, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: decision.atVersion });
      }
      const githubId = row?.githubId ?? null;
      if (githubId !== null) await endAccessOf(tx, githubId);
      const handedBack = githubId === null ? [] : await handBackJobsOf(tx, githubId, input.by, input.requestId);
      return { kind: "removed", login, was: decision.kind === "remove" ? decision.was : "removed", handedBack };
    }),
  );
}

const usersOfGitHubId = (db: Queryable, githubId: string) =>
  db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(and(eq(accounts.providerId, "github"), eq(accounts.accountId, githubId)));

export async function endSessionsOf(db: Queryable, githubId: string): Promise<void> {
  await db.delete(sessions).where(inArray(sessions.userId, usersOfGitHubId(db, githubId)));
}

async function endAccessOf(db: Queryable, githubId: string): Promise<void> {
  await endSessionsOf(db, githubId);
  await db.delete(passkeys).where(inArray(passkeys.userId, usersOfGitHubId(db, githubId)));
}

async function handBackJobsOf(tx: Tx, githubId: string, by: ActorId, requestId: string): Promise<JobId[]> {
  const drivers = (await usersOfGitHubId(tx, githubId)).map((holder) => actorOf(holder.userId));
  if (drivers.length === 0) return [];
  const driven = await tx.select({ id: jobs.id }).from(jobs).where(inArray(jobs.driver, drivers)).orderBy(jobs.id);
  const handed: JobId[] = [];
  for (const { id } of driven) {
    const job = JobId.parse(id);
    if (await handBackFrom(tx, by, job, drivers, requestId)) handed.push(job);
  }
  return handed;
}
