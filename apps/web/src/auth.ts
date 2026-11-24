import { decideSignIn, describeRefusal, type GitHubAccount, type OwnerBinding, type SignInDecision, type SignInRefusal } from "@factory/core";
import { type Db, schema } from "@factory/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./services";

const REQUIRED = ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const;

export interface AuthConfig {
  secret: string;
  baseURL: string;
  github: { clientId: string; clientSecret: string };
  ownerLogin: string | undefined;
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
  };
}

const BIND_ATTEMPTS = 3;

/** Stands in for an identity GitHub did not give us. Its empty login matches no configured owner, so it is always refused. */
const UNKNOWN_ACCOUNT: GitHubAccount = { id: "", login: "" };

export type OwnerDecision = Exclude<SignInDecision, { kind: "bind" }>;

/** Decides against the current binding and writes the binding the decision asks for. A write that loses to a concurrent one reads the winner and decides again. */
export async function authorizeOwner(database: Db, ownerLogin: string | undefined, account: GitHubAccount): Promise<OwnerDecision> {
  for (let attempt = 1; ; attempt++) {
    const [binding = null] = await database
      .select({ githubId: schema.ownerBinding.githubId, githubLogin: schema.ownerBinding.githubLogin })
      .from(schema.ownerBinding);
    const decision = decideSignIn({ account, ownerLogin, binding });
    if (decision.kind === "refuse") {
      console.warn(JSON.stringify({ level: "warn", msg: "owner refused", reason: decision.refusal.reason, githubId: account.id, githubLogin: account.login }));
    }
    if (decision.kind !== "bind") return decision;
    if (await replaceBinding(database, binding, decision.binding)) return { kind: "allow", role: decision.role };
    if (attempt === BIND_ATTEMPTS) throw new Error("The owner binding kept changing while signing in.");
  }
}

/** Writes `next` only if the row still holds `current`, so a concurrent bind is never overwritten. */
async function replaceBinding(database: Db, current: OwnerBinding | null, next: OwnerBinding): Promise<boolean> {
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

export type OwnerCheck = { kind: "owner"; user: { id: string; githubLogin: string } } | { kind: "signed_out" } | { kind: "refused"; refusal: SignInRefusal };

export function deniedPath(check: Exclude<OwnerCheck, { kind: "owner" }>): string {
  return check.kind === "signed_out" ? "/sign-in" : `/sign-in/error?error=${check.refusal.reason}`;
}

export function createAuth(config: AuthConfig, database: Db) {
  const betterAuthInstance = betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    database: drizzleAdapter(database, { provider: "pg", schema: schema.authTables }),
    telemetry: { enabled: false },
    disabledPaths: ["/update-user"],
    onAPIError: { errorURL: "/sign-in/error" },
    user: {
      additionalFields: { githubLogin: { type: "string", required: true } },
      // Gates creating, linking and signing in a user, so a refusal leaves no user and no session behind.
      validateUserInfo: async ({ source }) => {
        const account = (source.oauth?.providerId === "github" ? githubAccount(source.oauth.profile) : null) ?? UNKNOWN_ACCOUNT;
        const decision = await authorizeOwner(database, config.ownerLogin, account);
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
    plugins: [nextCookies()],
  });

  /** Re-decides on every request, so a session outlives neither a change of owner nor a rebinding. A refused user loses all their sessions. */
  async function checkOwner(headers: Headers): Promise<OwnerCheck> {
    const session = await betterAuthInstance.api.getSession({ headers });
    if (!session) return { kind: "signed_out" };
    const { user } = session;
    const [github] = await database
      .select({ id: schema.accounts.accountId })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, "github")));
    const account = github ? { id: github.id, login: user.githubLogin } : UNKNOWN_ACCOUNT;
    const decision = await authorizeOwner(database, config.ownerLogin, account);
    if (decision.kind === "allow") return { kind: "owner", user: { id: user.id, githubLogin: user.githubLogin } };
    await (await betterAuthInstance.$context).internalAdapter.deleteUserSessions(user.id);
    return { kind: "refused", refusal: decision.refusal };
  }

  return { ...betterAuthInstance, checkOwner };
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

export function auth(): Auth {
  instance ??= createAuth(authConfig(process.env), db().db);
  return instance;
}
