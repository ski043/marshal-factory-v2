import { decideSignIn, describeRefusal } from "@factory/core";
import { type Db, schema } from "@factory/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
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

export function createAuth(config: AuthConfig, database: Db) {
  return betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    database: drizzleAdapter(database, { provider: "pg", schema: schema.authTables }),
    telemetry: { enabled: false },
    disabledPaths: ["/update-user"],
    onAPIError: { errorURL: "/sign-in/error" },
    user: {
      additionalFields: { githubLogin: { type: "string", required: true } },
      // Gates creating, linking and signing in a user, so a refusal leaves no user and no session behind.
      validateUserInfo: ({ source }) => {
        const login = source.oauth?.providerId === "github" ? source.oauth.profile?.login : undefined;
        const decision = decideSignIn({ githubLogin: typeof login === "string" ? login : "", ownerLogin: config.ownerLogin });
        if (decision.kind === "allow") return;
        console.warn(JSON.stringify({ level: "warn", msg: "sign-in refused", reason: decision.refusal.reason, githubLogin: login }));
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
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;

export function auth(): Auth {
  instance ??= createAuth(authConfig(process.env), db().db);
  return instance;
}
