import { type ActorId, normalizeLogin, parseActor } from "@factory/core";
import { randomUUID } from "node:crypto";
import { inviteMember, joinMember, seatFor } from "./members";
import type { Db } from "./pool";
import { accounts, users } from "./schema";

/** Gives a test actor what a member has in production: a user, its GitHub account and an active seat. Safe to call again. */
export async function seatMember(db: Db, actor: ActorId): Promise<void> {
  const user = parseActor(actor);
  const login = user.kind === "user" ? normalizeLogin(user.id) : null;
  if (user.kind !== "user" || login === null) throw new Error(`${actor} cannot hold a seat`);
  const githubId = `seat-${user.id}`;
  await db.insert(users).values({ id: user.id, name: login, email: `${login}@seat.test`, githubLogin: login }).onConflictDoNothing();
  await db.insert(accounts).values({ id: `account-${user.id}`, userId: user.id, providerId: "github", accountId: githubId }).onConflictDoNothing();
  const invited = await inviteMember(db, { login, by: actor, requestId: randomUUID(), ownerLogin: undefined, now: new Date() });
  if (invited.kind === "refused" && invited.reason === "already_member") return;
  if (invited.kind !== "invited") throw new Error(`seating ${login} was ${invited.kind}`);
  const seat = await seatFor(db, { id: githubId, login });
  if (!seat || (await joinMember(db, { login, githubId, githubLogin: login, atVersion: seat.version })) !== "joined") throw new Error(`${login} did not join`);
}
