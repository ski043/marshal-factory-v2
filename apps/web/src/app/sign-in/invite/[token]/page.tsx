import { INVITE_TOKEN, inviteByToken } from "@factory/db";
import Link from "next/link";
import { db } from "../../../../services";
import { signInWithGitHub } from "../../actions";

export const dynamic = "force-dynamic";

const NOT_VALID = {
  title: "Invite link not valid",
  body: "This invite link was revoked, replaced by a newer link, or already used. Ask the owner for a new link.",
};

const EXPIRED = { title: "Invite expired", body: "This invite link has expired. Ask the owner for a new link." };

function UnusableInvite({ title, body }: { title: string; body: string }) {
  return (
    <main>
      <h1>{title}</h1>
      <p>{body}</p>
      <Link href="/sign-in">Back to sign-in</Link>
    </main>
  );
}

export default async function InviteLanding({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = INVITE_TOKEN.test(token) ? await inviteByToken(db().db, token) : null;
  if (invite === null) return <UnusableInvite {...NOT_VALID} />;
  if (invite.expiresAt <= new Date()) return <UnusableInvite {...EXPIRED} />;
  return (
    <main>
      <h1>Marshal Factory</h1>
      <p>
        You are invited as the GitHub account <strong data-testid="invited-login">{invite.login}</strong>. Sign in to GitHub as that account to join.
      </p>
      <form action={signInWithGitHub}>
        <input type="hidden" name="token" value={token} />
        <button type="submit">Sign in with GitHub</button>
      </form>
    </main>
  );
}
