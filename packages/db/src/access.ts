import { and, eq, inArray } from "drizzle-orm";
import type { Queryable } from "./pool";
import { accounts, passkeys, sessions } from "./schema";

export const usersOfGitHubId = (db: Queryable, githubId: string) =>
  db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(and(eq(accounts.providerId, "github"), eq(accounts.accountId, githubId)));

/** Ends every way a GitHub account's users get in without GitHub: their sessions and their passkeys. */
export async function endAccessOf(db: Queryable, githubId: string): Promise<void> {
  const users = usersOfGitHubId(db, githubId);
  await db.delete(sessions).where(inArray(sessions.userId, users));
  await db.delete(passkeys).where(inArray(passkeys.userId, users));
}
