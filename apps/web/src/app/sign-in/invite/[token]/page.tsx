import { INVITE_TOKEN, inviteByToken } from "@factory/db";
import Link from "next/link";
import { db } from "../../../../services";
import { signInWithInvite } from "../../actions";

export const dynamic = "force-dynamic";

export default async function InviteLanding({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = INVITE_TOKEN.test(token) ? await inviteByToken(db().db, token) : null;
  if (!invite || invite.expiresAt <= new Date()) {
    return (
      <main>
        <h1>{invite ? "Invite expired" : "Invite link not valid"}</h1>
        <p>{invite ? "This invite link has expired. Ask the owner for a new link." : "This invite link was revoked, replaced by a newer link, or already used. Ask the owner for a new link."}</p>
        <Link href="/sign-in">Back to sign-in</Link>
      </main>
    );
  }
  return (
    <main>
      <h1>Marshal Factory</h1>
      <p>
        You are invited as the GitHub account <strong data-testid="invited-login">{invite.login}</strong>. Sign in to GitHub as that account to join.
      </p>
      <form action={signInWithInvite}>
        <input type="hidden" name="token" value={token} />
        <button type="submit">Sign in with GitHub</button>
      </form>
    </main>
  );
}
