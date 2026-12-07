import type { Role } from "./actors";
import { decideSeatChange, type Seat } from "./seats";

export const OWNER_LOGIN_SETTING = "FACTORY_OWNER_GITHUB_LOGIN";
export const OWNER_ID_SETTING = "FACTORY_OWNER_GITHUB_ID";

export type GitHubAccount = { id: string; login: string };

export type OwnerBinding = { githubId: string; githubLogin: string };

export type SignInRefusal =
  | { reason: "not_invited"; githubLogin: string }
  | { reason: "invite_invalid"; githubLogin: string }
  | { reason: "invite_expired"; githubLogin: string }
  | { reason: "owner_not_configured"; setting: typeof OWNER_LOGIN_SETTING }
  | { reason: "owner_account_mismatch"; githubLogin: string; githubId: string; setting: typeof OWNER_LOGIN_SETTING };

export type SignInDecision =
  | { kind: "allow"; role: Role }
  | { kind: "bind"; role: Role; binding: OwnerBinding }
  | { kind: "join"; role: "member"; login: string; githubId: string; githubLogin: string; atVersion: number }
  | { kind: "refuse"; refusal: SignInRefusal };

export type SignInInput = {
  account: GitHubAccount;
  ownerLogin: string | undefined;
  pinnedOwnerId: string | undefined;
  binding: OwnerBinding | null;
  /** The active seat holding this GitHub id, else the seat named by the account's login. */
  seat: Seat | null;
  /** The hash of the invite token this sign-in carries; null on every per-request check. */
  presentedTokenHash: string | null;
  now: Date;
};

const isOwnerAccount = (githubId: string, binding: OwnerBinding | null, pin: string | undefined) =>
  pin === undefined ? binding === null || binding.githubId === githubId : pin === githubId;

/** GitHub logins are case-insensitive, so `Octocat` and `octocat` are one login. The owner rule runs first, so an owner never enters on a seat. */
export function decideSignIn(input: SignInInput): SignInDecision {
  const { account, ownerLogin, pinnedOwnerId, binding } = input;
  const owner = ownerLogin?.trim().toLowerCase();
  const pin = pinnedOwnerId?.trim() || undefined;
  if (!owner) return { kind: "refuse", refusal: { reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING } };
  if (account.login.toLowerCase() !== owner) return decideMember(input);
  if (!isOwnerAccount(account.id, binding, pin)) return { kind: "refuse", refusal: { reason: "owner_account_mismatch", githubLogin: account.login, githubId: account.id, setting: OWNER_LOGIN_SETTING } };
  if (binding?.githubId === account.id && binding.githubLogin.toLowerCase() === owner) return { kind: "allow", role: "owner" };
  return { kind: "bind", role: "owner", binding: { githubId: account.id, githubLogin: account.login } };
}

function decideMember({ account, seat, presentedTokenHash, now }: SignInInput): SignInDecision {
  const githubLogin = account.login;
  if (seat?.state === "active" && seat.githubId === account.id) return { kind: "allow", role: "member" };
  if (seat?.state !== "invited" && presentedTokenHash === null) return { kind: "refuse", refusal: { reason: "not_invited", githubLogin } };
  const decision = decideSeatChange(seat, { kind: "join", account, tokenHash: presentedTokenHash }, now);
  if (decision.kind === "join" && seat) return { kind: "join", role: "member", login: seat.login, githubId: account.id, githubLogin, atVersion: decision.atVersion };
  const reason = decision.kind === "refuse" && decision.reason === "invite_expired" ? "invite_expired" : "invite_invalid";
  return { kind: "refuse", refusal: { reason, githubLogin } };
}

export function describeRefusal(refusal: SignInRefusal): string {
  switch (refusal.reason) {
    case "not_invited":
      return `The GitHub account ${refusal.githubLogin} is not invited to this factory.`;
    case "invite_invalid":
      return `This invite link does not admit the GitHub account ${refusal.githubLogin}. It was revoked, replaced by a newer link, or names another login. Ask the owner for a new link.`;
    case "invite_expired":
      return `The invite for ${refusal.githubLogin} has expired. Ask the owner for a new link.`;
    case "owner_not_configured":
      return `No owner is configured. Set ${refusal.setting} to the owner's GitHub login.`;
    case "owner_account_mismatch":
      return `The GitHub account ${refusal.githubLogin} (id ${refusal.githubId}) is not the account bound as owner. If the owner renamed their GitHub account, set ${refusal.setting} to their new login. To hand the factory to this account, also set ${OWNER_ID_SETTING} to ${refusal.githubId}.`;
  }
}
