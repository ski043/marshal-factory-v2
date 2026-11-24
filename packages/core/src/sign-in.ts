export const OWNER_LOGIN_SETTING = "FACTORY_OWNER_GITHUB_LOGIN";

export type Role = "owner";

export type SignInRefusal = { reason: "not_invited"; githubLogin: string } | { reason: "owner_not_configured"; setting: typeof OWNER_LOGIN_SETTING };

export type SignInDecision = { kind: "allow"; role: Role } | { kind: "refuse"; refusal: SignInRefusal };

export type SignInInput = {
  githubLogin: string;
  /** The configured owner's GitHub login; undefined or blank when none is set. */
  ownerLogin: string | undefined;
};

/** GitHub logins are case-insensitive, so `Octocat` and `octocat` are one account. */
export function decideSignIn({ githubLogin, ownerLogin }: SignInInput): SignInDecision {
  const owner = ownerLogin?.trim();
  if (!owner) return { kind: "refuse", refusal: { reason: "owner_not_configured", setting: OWNER_LOGIN_SETTING } };
  if (githubLogin.toLowerCase() === owner.toLowerCase()) return { kind: "allow", role: "owner" };
  return { kind: "refuse", refusal: { reason: "not_invited", githubLogin } };
}

export const REFUSAL_REASONS = ["not_invited", "owner_not_configured"] as const satisfies readonly SignInRefusal["reason"][];

export function describeRefusal(refusal: SignInRefusal): string {
  switch (refusal.reason) {
    case "not_invited":
      return `The GitHub account ${refusal.githubLogin} is not invited to this factory.`;
    case "owner_not_configured":
      return `No owner is configured. Set ${refusal.setting} to the owner's GitHub login.`;
  }
}
