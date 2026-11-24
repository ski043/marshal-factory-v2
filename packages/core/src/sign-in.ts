export const OWNER_LOGIN_SETTING = "FACTORY_OWNER_GITHUB_LOGIN";

export type Role = "owner";

export type GitHubAccount = { id: string; login: string };

export type OwnerBinding = { githubId: string; githubLogin: string };

export type SignInRefusal =
  | { reason: "not_invited"; githubLogin: string }
  | { reason: "owner_not_configured"; setting: typeof OWNER_LOGIN_SETTING }
  | { reason: "owner_account_mismatch"; githubLogin: string; setting: typeof OWNER_LOGIN_SETTING };

export type SignInDecision =
  | { kind: "allow"; role: Role }
  | { kind: "bind"; role: Role; binding: OwnerBinding }
  | { kind: "refuse"; refusal: SignInRefusal };

export type SignInInput = {
  account: GitHubAccount;
  ownerLogin: string | undefined;
  binding: OwnerBinding | null;
};

/** GitHub logins are case-insensitive, so `Octocat` and `octocat` are one login. */
export function decideSignIn({ account, ownerLogin, binding }: SignInInput): SignInDecision {
  const owner = ownerLogin?.trim().toLowerCase();
  if (!owner) return { kind: "refuse", refusal: { reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING } };
  if (account.login.toLowerCase() !== owner) return { kind: "refuse", refusal: { reason: "not_invited", githubLogin: account.login } };
  const current = binding?.githubLogin.toLowerCase() === owner ? binding : null;
  if (!current) return { kind: "bind", role: "owner", binding: { githubId: account.id, githubLogin: account.login } };
  if (current.githubId === account.id) return { kind: "allow", role: "owner" };
  return { kind: "refuse", refusal: { reason: "owner_account_mismatch", githubLogin: account.login, setting: OWNER_LOGIN_SETTING } };
}

export function describeRefusal(refusal: SignInRefusal): string {
  switch (refusal.reason) {
    case "not_invited":
      return `The GitHub account ${refusal.githubLogin} is not invited to this factory.`;
    case "owner_not_configured":
      return `No owner is configured. Set ${refusal.setting} to the owner's GitHub login.`;
    case "owner_account_mismatch":
      return `The GitHub login ${refusal.githubLogin} now belongs to a different GitHub account than the one bound as owner. If the owner renamed their GitHub account, set ${refusal.setting} to their new login.`;
  }
}
