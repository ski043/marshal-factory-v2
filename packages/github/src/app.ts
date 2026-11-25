// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/github/auth.ts@21ce196
import type { RepoFullName } from "@factory/core";
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { type Fetch, gitHubCall, repoPath } from "./http";

export interface AppCredentials {
  appId: string;
  privateKey: string;
}

type Level = "read" | "write";
export type Permissions = Readonly<Partial<Record<"contents" | "pull_requests" | "checks", Level>>>;

export const GRANTS = {
  clone: { contents: "read" },
  push: { contents: "write" },
  // GitHub's permission table lists only pull_requests for POST /pulls, but on a private repo it answers 422 "not all refs are readable" without contents.
  pullRequests: { pull_requests: "write", contents: "read" },
} as const satisfies Record<string, Permissions>;
export type Grant = keyof typeof GRANTS;

const IMPLIED: Readonly<Record<string, Level>> = { metadata: "read" };

const Installation = z.object({ id: z.number().int().positive() });
const TokenResponse = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  permissions: z.record(z.string(), z.enum(["read", "write"])),
});

const Installations = z.array(z.object({ id: z.number().int().positive(), account: z.object({ login: z.string() }).nullable() }));
export type Installations = z.infer<typeof Installations>;

export interface InstallationToken {
  token: string;
  expiresAt: Date;
}

const AppInfo = z.object({ slug: z.string().min(1) });

export interface GitHubApp {
  /** The login of the bot user GitHub commits as when this App writes through the API: `<slug>[bot]`. */
  botLogin(): Promise<string>;
  installations(): Promise<Installations>;
  installationId(repo: RepoFullName): Promise<number>;
  token(repo: RepoFullName, grant: Grant, installationId?: number): Promise<InstallationToken>;
  /** Ends an installation token before it expires. */
  revoke(token: string): Promise<void>;
}

export interface GitHubAppOptions {
  fetch?: Fetch;
  now?: () => number;
}

export function gitHubApp(credentials: AppCredentials, options: GitHubAppOptions = {}): GitHubApp {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const key = createPrivateKey(credentials.privateKey);
  const asApp = () => `Bearer ${appJwt(credentials.appId, key, now())}`;

  const installationId = async (repo: RepoFullName) =>
    (await gitHubCall(fetchFn, { method: "GET", path: `${repoPath(repo)}/installation`, authorization: asApp() }, Installation)).id;

  return {
    botLogin: async () => `${(await gitHubCall(fetchFn, { method: "GET", path: "/app", authorization: asApp() }, AppInfo)).slug}[bot]`,
    installations: () => gitHubCall(fetchFn, { method: "GET", path: "/app/installations?per_page=100", authorization: asApp() }, Installations),
    installationId,
    async token(repo, grant, installation) {
      const permissions = GRANTS[grant];
      const id = installation ?? (await installationId(repo));
      const name = repo.slice(repo.indexOf("/") + 1);
      const minted = await gitHubCall(
        fetchFn,
        { method: "POST", path: `/app/installations/${id}/access_tokens`, authorization: asApp(), body: { repositories: [name], permissions } },
        TokenResponse,
      );
      assertGranted(grant, permissions, minted.permissions);
      return { token: minted.token, expiresAt: new Date(minted.expires_at) };
    },
    async revoke(token) {
      await gitHubCall(fetchFn, { method: "DELETE", path: "/installation/token", authorization: `token ${token}` }, z.undefined());
    },
  };
}

function assertGranted(grant: Grant, wanted: Permissions, granted: Record<string, Level>) {
  const allowed: Record<string, Level> = { ...IMPLIED, ...wanted };
  const extra = Object.entries(granted).filter(([name, level]) => allowed[name] !== level);
  const missing = Object.entries(wanted).filter(([name, level]) => granted[name] !== level);
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(`GitHub granted ${JSON.stringify(granted)} for the ${grant} grant, which asked for ${JSON.stringify(wanted)}`);
  }
}

/** GitHub rejects an exp more than 10 minutes out; iat is backdated for clock drift. */
export function appJwt(appId: string, key: KeyObject, nowMs: number): string {
  const seconds = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

export interface CloneAccess {
  token: string;
  cloneUrl: string;
  expiresAt: Date;
}

/** The token travels apart from the URL, so neither the clone command nor .git/config ever holds it. */
export async function cloneAccess(app: GitHubApp, repo: RepoFullName): Promise<CloneAccess> {
  const { token, expiresAt } = await app.token(repo, "clone");
  return { token, expiresAt, cloneUrl: `https://github.com/${repo}.git` };
}
