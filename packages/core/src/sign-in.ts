import type { Role } from "./actors";

export const OWNER_LOGIN_SETTING = "FACTORY_OWNER_GITHUB_LOGIN";
export const OWNER_ID_SETTING = "FACTORY_OWNER_GITHUB_ID";

export type GitHubAccount = { id: string; login: string };

export type OwnerBinding = { githubId: string; githubLogin: string };

export type SignInRefusal =
  | { reason: "not_invited"; githubLogin: string }
  | { reason: "owner_not_configured"; setting: typeof OWNER_LOGIN_SETTING }
  | { reason: "owner_account_mismatch"; githubLogin: string; githubId: string; setting: typeof OWNER_LOGIN_SETTING };

export type SignInDecision =
  | { kind: "allow"; role: Role }
  | { kind: "bind"; role: Role; binding: OwnerBinding }
  | { kind: "refuse"; refusal: SignInRefusal };

export type SignInInput = {
  account: GitHubAccount;
  ownerLogin: string | undefined;
  pinnedOwnerId: string | undefined;
  binding: OwnerBinding | null;
};

const isOwnerAccount = (githubId: string, binding: OwnerBinding | null, pin: string | undefined) =>
  pin === undefined ? binding === null || binding.githubId === githubId : pin === githubId;

/** GitHub logins are case-insensitive, so `Octocat` and `octocat` are one login. */
export function decideSignIn({ account, ownerLogin, pinnedOwnerId, binding }: SignInInput): SignInDecision {
  const owner = ownerLogin?.trim().toLowerCase();
  const pin = pinnedOwnerId?.trim() || undefined;
  if (!owner) return { kind: "refuse", refusal: { reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING } };
  if (account.login.toLowerCase() !== owner) return { kind: "refuse", refusal: { reason: "not_invited", githubLogin: account.login } };
  if (!isOwnerAccount(account.id, binding, pin)) return { kind: "refuse", refusal: { reason: "owner_account_mismatch", githubLogin: account.login, githubId: account.id, setting: OWNER_LOGIN_SETTING } };
  if (binding?.githubId === account.id && binding.githubLogin.toLowerCase() === owner) return { kind: "allow", role: "owner" };
  return { kind: "bind", role: "owner", binding: { githubId: account.id, githubLogin: account.login } };
}

export function describeRefusal(refusal: SignInRefusal): string {
  switch (refusal.reason) {
    case "not_invited":
      return `The GitHub account ${refusal.githubLogin} is not invited to this factory.`;
    case "owner_not_configured":
      return `No owner is configured. Set ${refusal.setting} to the owner's GitHub login.`;
    case "owner_account_mismatch":
      return `The GitHub account ${refusal.githubLogin} (id ${refusal.githubId}) is not the account bound as owner. If the owner renamed their GitHub account, set ${refusal.setting} to their new login. To hand the factory to this account, also set ${OWNER_ID_SETTING} to ${refusal.githubId}.`;
  }
}
