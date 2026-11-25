import { decideSignIn, describeRefusal, type GitHubAccount, type OwnerBinding, type SignInDecision, type SignInRefusal } from "@factory/core";
import { type Db, schema } from "@factory/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { db } from "./services";

const REQUIRED = ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const;

export interface AuthConfig {
  secret: string;
  baseURL: string;
  github: { clientId: string; clientSecret: string };
  ownerLogin: string | undefined;
  ownerId: string | undefined;
}

export function authConfig(env: Record<string, string | undefined>): AuthConfig {
  const baseURL = env.BETTER_AUTH_URL || env.RENDER_EXTERNAL_URL;
  const missing: string[] = REQUIRED.filter((name) => !env[name]);
  if (!baseURL) missing.push("BETTER_AUTH_URL or RENDER_EXTERNAL_URL");
  if (missing.length > 0) throw new Error(`Sign-in is not configured: set ${missing.join(", ")}.`);
  const value = (name: (typeof REQUIRED)[number]) => env[name] ?? "";
  return {
    secret: value("BETTER_AUTH_SECRET"),
    baseURL: baseURL ?? "",
    github: { clientId: value("GITHUB_CLIENT_ID"), clientSecret: value("GITHUB_CLIENT_SECRET") },
    ownerLogin: env.FACTORY_OWNER_GITHUB_LOGIN,
    ownerId: env.FACTORY_OWNER_GITHUB_ID,
  };
}

const BIND_ATTEMPTS = 3;

export type OwnerDecision = Exclude<SignInDecision, { kind: "bind" }>;

export type OwnerSettings = Pick<AuthConfig, "ownerLogin" | "ownerId">;

export async function authorizeOwner(database: Db, owner: OwnerSettings, account: GitHubAccount): Promise<OwnerDecision> {
  for (let attempt = 1; ; attempt++) {
    const [binding = null] = await database
      .select({ githubId: schema.ownerBinding.githubId, githubLogin: schema.ownerBinding.githubLogin })
      .from(schema.ownerBinding);
    const decision = decideSignIn({ account, ownerLogin: owner.ownerLogin, ownerId: owner.ownerId, binding });
    if (decision.kind === "refuse") {
      const loud = decision.refusal.reason === "owner_account_mismatch";
      const line = { level: loud ? "error" : "warn", msg: "owner refused", reason: decision.refusal.reason, githubId: account.id, githubLogin: account.login, boundGithubId: binding?.githubId };
      (loud ? console.error : console.warn)(JSON.stringify(line));
    }
    if (decision.kind !== "bind") return decision;
    if (await compareAndSetBinding(database, binding, decision.binding)) {
      if (binding) console.warn(JSON.stringify({ level: "warn", msg: "owner rebound", from: binding, to: decision.binding }));
      await purgeOtherSessions(database, decision.binding.githubId);
      return { kind: "allow", role: decision.role };
    }
    if (attempt === BIND_ATTEMPTS) throw new Error("The owner binding kept changing while signing in.");
  }
}

/** After a bind, only the bound GitHub account may hold a session. */
async function purgeOtherSessions(database: Db, githubId: string): Promise<void> {
  const owners = database
    .select({ userId: schema.accounts.userId })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.providerId, "github"), eq(schema.accounts.accountId, githubId)));
  await database.delete(schema.sessions).where(notInArray(schema.sessions.userId, owners));
}

async function compareAndSetBinding(database: Db, current: OwnerBinding | null, next: OwnerBinding): Promise<boolean> {
  const t = schema.ownerBinding;
  const written = await database
    .insert(t)
    .values(next)
    .onConflictDoUpdate({
      target: t.singleton,
      set: { ...next, boundAt: sql`now()` },
      setWhere: current ? sql`${t.githubId} = ${current.githubId} and ${t.githubLogin} = ${current.githubLogin}` : sql`false`,
    })
    .returning({ githubId: t.githubId });
  return written.length > 0;
}

function githubAccount(profile: Record<string, unknown> | undefined): GitHubAccount | null {
  const id = profile?.id;
  const login = profile?.login;
  return (typeof id === "number" || typeof id === "string") && typeof login === "string" ? { id: String(id), login } : null;
}

export type OwnerCheck = { kind: "owner"; user: { id: string; githubLogin: string }; sessionId: string } | { kind: "signed_out" } | { kind: "refused"; refusal: SignInRefusal };

export function deniedPath(check: Exclude<OwnerCheck, { kind: "owner" }>): string {
  return check.kind === "signed_out" ? "/sign-in" : `/sign-in/error?error=${check.refusal.reason}`;
}

/** The only Better Auth routes served over HTTP. Sign-in, the session and sign-out go through `auth.api` on the server. */
export const AUTH_ROUTES: readonly string[] = ["/api/auth/callback/github"];

const WITHOUT_TOKENS = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

export function createAuth(config: AuthConfig, database: Db) {
  const betterAuthInstance = betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    database: drizzleAdapter(database, { provider: "pg", schema: schema.authTables }),
    telemetry: { enabled: false },
    onAPIError: { errorURL: "/sign-in/error" },
    user: {
      additionalFields: { githubLogin: { type: "string", required: true } },
      // Gates creating, linking and signing in a user, so a refusal leaves no user and no session behind.
      validateUserInfo: async ({ source }) => {
        const account = source.oauth?.providerId === "github" ? githubAccount(source.oauth.profile) : null;
        if (!account) return { error: "github_profile_invalid", errorDescription: "GitHub returned no account id and login." };
        const decision = await authorizeOwner(database, config, account);
        if (decision.kind === "allow") return;
        return { error: decision.refusal.reason, errorDescription: describeRefusal(decision.refusal) };
      },
    },
    socialProviders: {
      github: {
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
        overrideUserInfoOnSignIn: true,
        mapProfileToUser: (profile) => ({ githubLogin: profile.login }),
      },
    },
    // The factory never calls GitHub as the user, so it keeps none of the user's OAuth tokens.
    databaseHooks: {
      account: {
        create: { before: async (account) => ({ data: { ...account, ...WITHOUT_TOKENS } }) },
        update: { before: async (account) => ({ data: { ...account, ...WITHOUT_TOKENS } }) },
      },
    },
    plugins: [nextCookies()],
  });

  const handler = (request: Request): Promise<Response> =>
    AUTH_ROUTES.includes(new URL(request.url).pathname) ? betterAuthInstance.handler(request) : Promise.resolve(new Response("Not found.", { status: 404 }));

  async function enforceOwner(headers: Headers): Promise<OwnerCheck> {
    const session = await betterAuthInstance.api.getSession({ headers });
    if (!session) return { kind: "signed_out" };
    const { user } = session;
    const [github] = await database
      .select({ id: schema.accounts.accountId })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, "github")));
    const decision: OwnerDecision = github
      ? await authorizeOwner(database, config, { id: github.id, login: user.githubLogin })
      : { kind: "refuse", refusal: { reason: "not_invited", githubLogin: user.githubLogin } };
    if (decision.kind === "allow") return { kind: "owner", user: { id: user.id, githubLogin: user.githubLogin }, sessionId: session.session.id };
    await (await betterAuthInstance.$context).internalAdapter.deleteUserSessions(user.id);
    return { kind: "refused", refusal: decision.refusal };
  }

  return { ...betterAuthInstance, handler, enforceOwner };
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

export function auth(): Auth {
  instance ??= createAuth(authConfig(process.env), db().db);
  return instance;
}
