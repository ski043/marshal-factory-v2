import { createHash, randomBytes } from "node:crypto";
import { type ActorId, actorOf, decideSeatChange, type GitHubAccount, INVITE_TTL_MS, JobId, normalizeLogin, type Seat, type SeatRefusal, type SeatState } from "@factory/core";
import { memberInvited, memberJoined, memberRemoved } from "@factory/events";
import { and, eq, inArray } from "drizzle-orm";
import type { Db, Queryable, Tx } from "./pool";
import { accounts, events, jobs, members, sessions } from "./schema";
import { insertEvents, isDeadlock, VersionConflict } from "./store";
import { memberStream } from "./streams";

const SOURCE = "web";
const MAX_TRIES = 3;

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

/** The seat a GitHub account signs in on: the active seat holding its id, else the seat named by its login. */
export async function seatFor(db: Queryable, account: GitHubAccount): Promise<Seat | null> {
  const [held] = await db.select().from(members).where(and(eq(members.githubId, account.id), eq(members.state, "active")));
  if (held) return seatOf(held);
  const login = normalizeLogin(account.login);
  return login === null ? null : seatOfLogin(db, login);
}

export type MemberRow = Pick<MemberRecord, "login" | "githubLogin" | "invitedBy" | "invitedAt" | "joinedAt" | "removedAt" | "expiresAt"> & { state: SeatState };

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

/** What an invite link's landing page may show: the login it invites, while the link can still admit someone. */
export async function inviteByToken(db: Queryable, token: string): Promise<{ login: string; expiresAt: Date } | null> {
  const [row] = await db
    .select({ login: members.login, expiresAt: members.expiresAt })
    .from(members)
    .where(and(eq(members.tokenHash, hashInviteToken(token)), eq(members.state, "invited")));
  return row?.expiresAt ? { login: row.login, expiresAt: row.expiresAt } : null;
}

async function withRetries<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof VersionConflict || isDeadlock(error)) || tries >= MAX_TRIES) throw error;
    }
  }
}

const keyed = async (tx: Tx, key: string) => (await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key))).length > 0;

export type InviteResult =
  | { kind: "invited"; login: string; token: string; expiresAt: Date }
  | { kind: "repeated" }
  | { kind: "refused"; reason: "bad_login" | Extract<SeatRefusal, "is_owner" | "already_member"> };

/** Invites a login, or gives an open or removed seat a new link. Only the token's hash is stored, so the token in the result is its one showing. */
export async function inviteMember(db: Db, input: { login: string; by: ActorId; requestId: string; ownerLogin: string | undefined; now: Date }): Promise<InviteResult> {
  const login = normalizeLogin(input.login);
  if (login === null) return { kind: "refused", reason: "bad_login" };
  const key = `member.invited:${login}:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<InviteResult> => {
      if (await keyed(tx, key)) return { kind: "repeated" };
      const decision = decideSeatChange(await seatOfLogin(tx, login), { kind: "invite", login, ownerLogin: input.ownerLogin }, input.now);
      if (decision.kind === "refuse") return { kind: "refused", reason: decision.reason === "is_owner" ? "is_owner" : "already_member" };
      if (decision.kind !== "invite") throw new Error(`an invite of ${login} decided ${decision.kind}`);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(input.now.getTime() + INVITE_TTL_MS);
      const payload = { login, token_hash: hashInviteToken(token), expires_at: expiresAt.toISOString(), by: input.by, request_id: input.requestId };
      await insertEvents(tx, memberStream(login), [{ type: memberInvited, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: decision.atVersion });
      return { kind: "invited", login, token, expiresAt };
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
    await db.transaction((tx) => insertEvents(tx, memberStream(join.login), [{ type: memberJoined, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: join.atVersion }));
    return "joined";
  } catch (error) {
    if (error instanceof VersionConflict) return "stale";
    throw error;
  }
}

export type RemoveResult = { kind: "removed"; login: string; was: "invited" | "member" | "removed"; drives: JobId[] } | { kind: "refused"; reason: "bad_login" | "not_invited" };

/**
 * Revokes an invite or removes a member, and ends that member's sessions in the same transaction. `drives` lists the jobs
 * the removed member still holds, so the caller can hand them back; a repeat of the same request lists them again.
 */
export async function removeMember(db: Db, input: { login: string; by: ActorId; requestId: string }): Promise<RemoveResult> {
  const login = normalizeLogin(input.login);
  if (login === null) return { kind: "refused", reason: "bad_login" };
  const key = `member.removed:${login}:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<RemoveResult> => {
      const [row] = await tx.select().from(members).where(eq(members.login, login));
      const decision = (await keyed(tx, key)) ? ({ kind: "unchanged" } as const) : decideSeatChange(row ? seatOf(row) : null, { kind: "remove" }, new Date());
      if (decision.kind === "refuse") return { kind: "refused", reason: "not_invited" };
      if (decision.kind === "remove") {
        const payload = { login, by: input.by, request_id: input.requestId, was: decision.was };
        await insertEvents(tx, memberStream(login), [{ type: memberRemoved, source: SOURCE, payload, idempotencyKey: key }], { expectedVersion: decision.atVersion });
      }
      const githubId = row?.githubId ?? null;
      if (githubId !== null) await endSessionsOf(tx, githubId);
      const drives = githubId === null ? [] : await jobsDrivenBy(tx, githubId);
      return { kind: "removed", login, was: decision.kind === "remove" ? decision.was : "removed", drives };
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

async function jobsDrivenBy(db: Queryable, githubId: string): Promise<JobId[]> {
  const actors = (await usersOfGitHubId(db, githubId)).map((holder) => actorOf(holder.userId));
  if (actors.length === 0) return [];
  const rows = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.driver, actors));
  return rows.map((row) => JobId.parse(row.id));
}
