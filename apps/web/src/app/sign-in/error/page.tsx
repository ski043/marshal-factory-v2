import { describeRefusal, OWNER_ID_SETTING, OWNER_LOGIN_SETTING, type SignInRefusal } from "@factory/core";
import Link from "next/link";

const REFUSALS: Record<SignInRefusal["reason"], { title: string; body: string }> = {
  not_invited: {
    title: "Not invited",
    body: "This GitHub account is not invited to this factory. Ask the owner for an invite. To use a different account, sign out of GitHub first.",
  },
  invite_invalid: {
    title: "Invite link not valid",
    body: "This invite link does not admit this GitHub account. The owner may have revoked it or made a newer link, or it names another GitHub login. Ask the owner for a new link, and sign in to GitHub as the invited account.",
  },
  invite_expired: {
    title: "Invite expired",
    body: "This invite link has expired. Invite links last seven days. Ask the owner for a new link.",
  },
  owner_account_mismatch: {
    title: "Not the owner account",
    body: `This GitHub account is not the account bound as owner. If the owner renamed their GitHub account, set ${OWNER_LOGIN_SETTING} to their new login. To hand the factory to another account, also set ${OWNER_ID_SETTING} to that account's GitHub id.`,
  },
  owner_not_configured: {
    title: "No owner configured",
    body: describeRefusal({ reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING }),
  },
};

const isRefusal = (code: string): code is SignInRefusal["reason"] => Object.hasOwn(REFUSALS, code);

export default async function SignInError({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  const { error } = await searchParams;
  const code = typeof error === "string" ? error : "unknown";
  const { title, body } = isRefusal(code) ? REFUSALS[code] : { title: "Sign-in failed", body: `GitHub sign-in did not complete (${code}).` };
  return (
    <main>
      <h1>{title}</h1>
      <p>{body}</p>
      <Link href="/sign-in">Back to sign-in</Link>
    </main>
  );
}
