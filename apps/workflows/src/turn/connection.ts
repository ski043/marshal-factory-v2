import { HARNESSES, isProviderId, type ProviderId, recipeEgress, type SandboxId, type TurnProgress } from "@factory/core";
import { type ConnectionSecret, loadPinnedRecipe } from "@factory/db";
import { CREDS_ROOT, driverHost, FACTORY_ROOT, LOGIN_FILE_ABSENT, LoginText, readLoginFileCommand, type TurnAuth, turnPaths } from "@factory/driver/host";
import type { NetworkPolicy } from "@factory/sandbox";
import { z } from "zod";
import type { TurnDeps } from "./deps";

const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

export const authOf = (secret: ConnectionSecret): TurnAuth => (secret.method === "api_key" ? { kind: "api_key", value: secret.apiKey } : { kind: "file", text: secret.authFile });

export type JobPolicy = { kind: "ready"; policy: NetworkPolicy } | { kind: "not_connected" };

export async function jobPolicy(deps: TurnDeps, p: TurnProgress): Promise<JobPolicy> {
  const { harness } = p.job;
  let hosts: readonly string[] = HARNESSES[harness].egress.proxy;
  if (isProviderId(harness)) {
    const method = await deps.connections.method(harness);
    if (!method) return { kind: "not_connected" };
    hosts = HARNESSES[harness].egress[method];
  }
  const recipeHosts = p.setup.state === "none" ? [] : recipeEgress(await loadPinnedRecipe(deps.db, p.setup.recipe));
  return { kind: "ready", policy: withHosts(deps.networkPolicy, [...hosts, ...recipeHosts]) };
}

/** An allow-list widened by the hosts; an allow-all policy stays as it is. */
export const withHosts = (base: NetworkPolicy, hosts: readonly string[]): NetworkPolicy => (base.type === "allow-list" ? { type: "allow-list", hosts: [...new Set([...base.hosts, ...hosts])] } : base);

export type TurnCredential = { kind: "proxy" | "api_key"; auth: TurnAuth } | { kind: "file"; auth: TurnAuth; signedInAt: Date } | { kind: "not_connected" };

export async function turnCredential(deps: TurnDeps, p: TurnProgress): Promise<TurnCredential> {
  const { harness } = p.job;
  if (!isProviderId(harness)) return { kind: "proxy", auth: { kind: "proxy", base_url: deps.llm.baseUrl, token: deps.llm.tokenFor(p.turn.id) } };
  const opened = await deps.connections.open(harness);
  if (!opened) return { kind: "not_connected" };
  return opened.secret.method === "subscription" ? { kind: "file", auth: authOf(opened.secret), signedInAt: opened.updatedAt } : { kind: "api_key", auth: authOf(opened.secret) };
}

const SignIn = z.strictObject({ updated_at: z.iso.datetime({ offset: true }) });

const root = (deps: TurnDeps) => deps.driver.root ?? FACTORY_ROOT;
const signInPath = (deps: TurnDeps, p: TurnProgress) => `${turnPaths(root(deps), p.turn.id).dir}/sign-in.json`;

export async function recordSignIn(deps: TurnDeps, p: TurnProgress, sandboxId: SandboxId, signedInAt: Date): Promise<void> {
  await deps.sandboxes.writeFile(sandboxId, signInPath(deps, p), JSON.stringify(SignIn.parse({ updated_at: signedInAt.toISOString() })));
}

async function readIfPresent(deps: TurnDeps, sandboxId: SandboxId, path: string): Promise<string | null> {
  if ((await deps.sandboxes.exec(sandboxId, `test -f ${q(path)}`)).exitCode !== 0) return null;
  return new TextDecoder().decode(await deps.sandboxes.readFile(sandboxId, path));
}

async function readLoginFile(deps: TurnDeps, sandboxId: SandboxId, provider: ProviderId): Promise<string | null> {
  const read = await deps.sandboxes.exec(sandboxId, readLoginFileCommand(deps.driver.credsRoot ?? CREDS_ROOT, provider, deps.workspace.user));
  if (read.exitCode === LOGIN_FILE_ABSENT) return null;
  if (read.exitCode !== 0) throw new Error(`reading the login file exited ${read.exitCode}: ${read.stderr.trim()}`);
  return LoginText.parse(read.stdout);
}

/** Codex, Cursor and Grok refresh their login files during a turn (contract §5). */
export async function writeBackLogin(deps: TurnDeps, p: TurnProgress): Promise<void> {
  const { harness } = p.job;
  if (!isProviderId(harness) || p.sandbox.state !== "attached") return;
  const { sandboxId } = p.sandbox;
  try {
    const signIn = await readIfPresent(deps, sandboxId, signInPath(deps, p));
    if (signIn === null) return;
    const auth = (await driverHost(deps.sandboxes, sandboxId, deps.driver).input(p.turn.id))?.auth;
    const now = await readLoginFile(deps, sandboxId, harness);
    if (auth?.kind !== "file" || now === null || now === auth.text) return;
    const result = await deps.connections.writeBack(harness, now, new Date(SignIn.parse(JSON.parse(signIn)).updated_at));
    deps.log(result === "written" ? "the refreshed login file was sealed back" : "the login file changed, but a newer sign-in replaced the connection; kept the newer one", { turn: p.turn.id, provider: harness });
  } catch (error) {
    deps.log("could not write the login file back", { turn: p.turn.id, provider: harness, error: String(error) });
  }
}
