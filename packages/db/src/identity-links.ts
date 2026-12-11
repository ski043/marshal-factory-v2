import type { ConnectedSource, Principal } from "@factory/core";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { principalOfGitHubUser } from "./actors";
import type { Db, Queryable, Tx } from "./pool";
import { accounts, identityLinks, users } from "./schema";

export interface ExternalIdentity {
  provider: ConnectedSource;
  externalId: string;
  workspaceId: string;
  displayName: string;
}

export interface IdentityLink extends ExternalIdentity {
  linkedAt: Date;
}

/** `relinked`: the user had a link for this provider, which this one replaces. `moved`: the external account was linked to another user, `from`. */
export type LinkResult = { kind: "linked" } | { kind: "relinked" } | { kind: "moved"; from: string };

const serializeLinksOf = (tx: Tx, identity: ExternalIdentity) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`identity_links:${identity.provider}:${identity.externalId}`}, 0))`);

const lockUsersInIdOrder = (tx: Tx, ids: string[]) => tx.select({ id: users.id }).from(users).where(inArray(users.id, ids)).orderBy(asc(users.id)).for("update");

/**
 * Binds an external account to a user. The provider just proved the user controls it, so a link another user held moves here,
 * and the user's earlier link for the provider is replaced.
 */
export async function linkIdentity(db: Db, userId: string, identity: ExternalIdentity, now = new Date()): Promise<LinkResult> {
  const t = identityLinks;
  const account = and(eq(t.provider, identity.provider), eq(t.externalId, identity.externalId));
  return db.transaction(async (tx) => {
    await serializeLinksOf(tx, identity);
    const [seen] = await tx.select({ userId: t.userId }).from(t).where(account);
    const locked = await lockUsersInIdOrder(tx, [userId, seen?.userId ?? userId]);
    if (!locked.some((user) => user.id === userId)) throw new Error(`no user ${userId} to link a ${identity.provider} account to`);
    const [holder] = await tx.select({ userId: t.userId }).from(t).where(account).for("update");
    const replaced = await tx
      .delete(t)
      .where(and(eq(t.userId, userId), eq(t.provider, identity.provider), ne(t.externalId, identity.externalId)))
      .returning({ externalId: t.externalId });
    const row = { userId, workspaceId: identity.workspaceId, displayName: identity.displayName, linkedAt: now };
    await tx
      .insert(t)
      .values({ provider: identity.provider, externalId: identity.externalId, ...row })
      .onConflictDoUpdate({ target: [t.provider, t.externalId], set: row });
    if (holder && holder.userId !== userId) return { kind: "moved", from: holder.userId };
    return holder || replaced.length > 0 ? { kind: "relinked" } : { kind: "linked" };
  });
}

export async function unlinkIdentity(db: Queryable, userId: string, provider: ConnectedSource): Promise<boolean> {
  const deleted = await db
    .delete(identityLinks)
    .where(and(eq(identityLinks.userId, userId), eq(identityLinks.provider, provider)))
    .returning({ externalId: identityLinks.externalId });
  return deleted.length > 0;
}

export async function identitiesOf(db: Queryable, userId: string): Promise<IdentityLink[]> {
  const t = identityLinks;
  return db
    .select({ provider: t.provider, externalId: t.externalId, workspaceId: t.workspaceId, displayName: t.displayName, linkedAt: t.linkedAt })
    .from(t)
    .where(eq(t.userId, userId))
    .orderBy(asc(t.provider));
}

/**
 * The principal a linked external account acts as, when the link was proved in `workspaceId`, the workspace the factory is
 * connected to now. It resolves through the user's GitHub account and the same seat rule as GitHub actors, so a removed
 * member's links stop acting on the next request, and a re-invite restores them, with no write.
 */
export async function principalOfExternal(db: Queryable, provider: ConnectedSource, externalId: string, workspaceId: string): Promise<Principal | null> {
  const [linked] = await db
    .select({ userId: identityLinks.userId, githubId: accounts.accountId })
    .from(identityLinks)
    .innerJoin(accounts, and(eq(accounts.userId, identityLinks.userId), eq(accounts.providerId, "github")))
    .where(and(eq(identityLinks.provider, provider), eq(identityLinks.externalId, externalId), eq(identityLinks.workspaceId, workspaceId)));
  if (!linked) return null;
  const principal = await principalOfGitHubUser(db, Number(linked.githubId));
  return principal?.id === linked.userId ? principal : null;
}
