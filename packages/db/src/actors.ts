import { parseActor, type Principal, principalOf } from "@factory/core";
import { and, eq, inArray } from "drizzle-orm";
import type { Queryable } from "./pool";
import { accounts, ownerBinding, users } from "./schema";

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
      return [actor, ref.kind === "user" ? (login.get(ref.id) ?? actor) : actor];
    }),
  );
}

export async function ownerPrincipal(db: Queryable): Promise<Principal | null> {
  const [owner] = await db
    .select({ id: users.id, githubLogin: users.githubLogin })
    .from(ownerBinding)
    .innerJoin(accounts, and(eq(accounts.providerId, "github"), eq(accounts.accountId, ownerBinding.githubId)))
    .innerJoin(users, eq(users.id, accounts.userId));
  return owner ? principalOf(owner, "owner") : null;
}
