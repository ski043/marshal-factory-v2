import { HARNESSES, isProviderId, type SandboxId, type TurnProgress } from "@factory/core";
import type { ConnectionSecret } from "@factory/db";
import { CREDS_ROOT, FACTORY_ROOT, loginFilePath, type TurnAuth, TurnInput, turnPaths } from "@factory/driver/host";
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
  const base = deps.networkPolicy;
  return { kind: "ready", policy: base.type === "allow-list" ? { type: "allow-list", hosts: [...new Set([...base.hosts, ...hosts])] } : base };
}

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

/** Codex, Cursor and Grok refresh their login files during a turn (contract §5). */
export async function writeBackLogin(deps: TurnDeps, p: TurnProgress): Promise<void> {
  const { harness } = p.job;
  if (!isProviderId(harness) || p.sandbox.state !== "attached") return;
  const { sandboxId } = p.sandbox;
  const loginFile = loginFilePath(deps.driver.credsRoot ?? CREDS_ROOT, harness);
  try {
    const signIn = await readIfPresent(deps, sandboxId, signInPath(deps, p));
    if (signIn === null) return;
    const { auth } = TurnInput.parse(JSON.parse(new TextDecoder().decode(await deps.sandboxes.readFile(sandboxId, turnPaths(root(deps), p.turn.id).input))));
    const now = await readIfPresent(deps, sandboxId, loginFile);
    if (auth.kind !== "file" || now === null || now === auth.text) return;
    const result = await deps.connections.writeBack(harness, now, new Date(SignIn.parse(JSON.parse(signIn)).updated_at));
    deps.log(result === "written" ? "the refreshed login file was sealed back" : "the login file changed, but a newer sign-in replaced the connection; kept the newer one", { turn: p.turn.id, provider: harness });
  } catch (error) {
    deps.log("could not write the login file back", { turn: p.turn.id, provider: harness, error: String(error) });
  }
}
