export const OWNER_LOGIN_SETTING = "FACTORY_OWNER_GITHUB_LOGIN";
export const OWNER_ID_SETTING = "FACTORY_OWNER_GITHUB_ID";

export type Role = "owner";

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
  /** Pins the owner to one GitHub id. Only this pin can move an existing binding to a different id. */
  ownerId: string | undefined;
  binding: OwnerBinding | null;
};

/**
 * GitHub logins are case-insensitive, so `Octocat` and `octocat` are one login. Once bound, the owner is a GitHub id:
 * changing the configured login follows a rename of the same account, and handing the factory to another account
 * takes the id pin as well, so whoever controls the login setting alone cannot take it over.
 */
export function decideSignIn({ account, ownerLogin, ownerId, binding }: SignInInput): SignInDecision {
  const owner = ownerLogin?.trim().toLowerCase();
  const pin = ownerId?.trim() || undefined;
  if (!owner) return { kind: "refuse", refusal: { reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING } };
  if (account.login.toLowerCase() !== owner) return { kind: "refuse", refusal: { reason: "not_invited", githubLogin: account.login } };
  const otherAccount = pin === undefined ? binding !== null && binding.githubId !== account.id : pin !== account.id;
  if (otherAccount) return { kind: "refuse", refusal: { reason: "owner_account_mismatch", githubLogin: account.login, githubId: account.id, setting: OWNER_LOGIN_SETTING } };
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
