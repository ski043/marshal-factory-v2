import { parseActor, type Principal, principalOf } from "@factory/core";
import { and, eq, inArray } from "drizzle-orm";
import type { Queryable } from "./pool";
import { accounts, ownerBinding, users } from "./schema";

/** A GitHub actor carries its login, so it displays as `@login` with no read. */
export async function resolveActors(db: Queryable, actors: readonly string[]): Promise<Record<string, string>> {
  const ids = actors.flatMap((actor) => {
    const ref = parseActor(actor);
    return ref.kind === "user" ? [ref.id] : [];
  });
  const found = ids.length ? await db.select({ id: users.id, login: users.githubLogin }).from(users).where(inArray(users.id, ids)) : [];
  const login = new Map(found.map((u) => [u.id, u.login]));
  return Object.fromEntries(
    actors.map((actor) => {
      const ref = parseActor(actor);
      return [actor, ref.kind === "user" ? (login.get(ref.id) ?? actor) : ref.kind === "github" ? `@${ref.login}` : actor];
    }),
  );
}

const ownerQuery = (db: Queryable) =>
  db
    .select({ id: users.id, githubLogin: users.githubLogin })
    .from(ownerBinding)
    .innerJoin(accounts, and(eq(accounts.providerId, "github"), eq(accounts.accountId, ownerBinding.githubId)))
    .innerJoin(users, eq(users.id, accounts.userId));

export async function ownerPrincipal(db: Queryable): Promise<Principal | null> {
  const [owner] = await ownerQuery(db);
  return owner ? principalOf(owner, "owner") : null;
}

/** The factory principal whose account links this GitHub user id. The owner is the only principal today. */
export async function principalOfGitHubUser(db: Queryable, githubId: number): Promise<Principal | null> {
  const [owner] = await ownerQuery(db).where(eq(ownerBinding.githubId, String(githubId)));
  return owner ? principalOf(owner, "owner") : null;
}
