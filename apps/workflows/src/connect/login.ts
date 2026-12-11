import { ActorId, HARNESSES, isOpenLoginState, lastLineOf, LOGIN_SPECS, type Login, type LoginEvent, loginSandboxName, LOGIN_PROVIDER_IDS, type LoginProviderId, type ProvisionHash, type SandboxGroupId, type SandboxId, stepLogin, SWEEP } from "@factory/core";
import { approveLogin, type Db, endLogin, getLogin, markLoginWaiting, recordLoginSandbox, type SealingKeys } from "@factory/db";
import type { SandboxClient } from "@factory/sandbox";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { createFromReadySnapshot } from "../snapshot-sandbox";

export const ConnectLoginInput = z.strictObject({ login: z.uuid(), provider: z.enum(LOGIN_PROVIDER_IDS), actor: ActorId });
export type ConnectLoginInput = z.infer<typeof ConnectLoginInput>;

export interface LoginDeps {
  db: Db;
  keys: SealingKeys;
  sandboxes: Pick<SandboxClient, "create" | "getSnapshot" | "waitUntilRunning" | "execStream" | "exec" | "readFile" | "terminate" | "get">;
  groupId: SandboxGroupId;
  provisionHash: ProvisionHash;
  clock: () => Date;
  pollMs: number;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

const OUTPUT_KEPT_CHARS = 16_000;
const LOGIN_SANDBOX_TIMEOUT_SECONDS = SWEEP.loginKeepMs / 1_000;

type Exited = { kind: "exit"; code: number } | { kind: "dropped"; error: unknown };

export type LoginOutcome = Login["state"] | "not_open" | "no_snapshot";

export async function connectLogin(deps: LoginDeps, input: ConnectLoginInput): Promise<LoginOutcome> {
  const { login: id, provider } = input;
  const row = await getLogin(deps.db, id);
  if (!row || row.provider !== provider || !isOpenLoginState(row.state)) return "not_open";
  let sandboxId: SandboxId | null = null;
  try {
    const made = await createFromReadySnapshot(deps, {
      name: loginSandboxName(provider, id),
      networkPolicy: { type: "allow-list", hosts: HARNESSES[provider].loginEgress },
      timeoutSeconds: LOGIN_SANDBOX_TIMEOUT_SECONDS,
    });
    if (made.kind === "no_snapshot") {
      await endLogin(deps.db, id, "failed", "No base snapshot is ready yet. Try again in a few minutes.");
      return "no_snapshot";
    }
    const { sandbox } = made;
    sandboxId = sandbox.id;
    deps.log("login sandbox created", { login: id, provider, sandboxId });
    if (!(await recordLoginSandbox(deps.db, id, sandbox.id))) return "cancelled";
    if (sandbox.status === "creating") await deps.sandboxes.waitUntilRunning(sandbox.id);
    const login = await holdLogin(deps, input, sandbox.id);
    deps.log("login ended", { login: id, provider, state: login.state });
    return login.state;
  } catch (error) {
    await endLogin(deps.db, id, "failed", "The sign-in stopped on an error. Start it again.");
    throw error;
  } finally {
    if (sandboxId) await deps.sandboxes.terminate(sandboxId);
  }
}

async function holdLogin(deps: LoginDeps, { login: id, provider, actor }: ConnectLoginInput, sandboxId: SandboxId): Promise<Login> {
  const spec = LOGIN_SPECS[provider];
  const stop = new AbortController();
  let output = "";
  const keep = (data: string) => {
    output = (output + data).slice(-OUTPUT_KEPT_CHARS);
  };
  let head = "";
  const exited: Promise<Exited> = deps.sandboxes
    .execStream(sandboxId, spec.command, {
      timeoutMs: (LOGIN_SANDBOX_TIMEOUT_SECONDS - 60) * 1_000,
      signal: stop.signal,
      onData: (_stream, data) => {
        if (head.length < OUTPUT_KEPT_CHARS) head += data;
        keep(data);
      },
    })
    .then(
      (code): Exited => ({ kind: "exit", code }),
      (error: unknown): Exited => ({ kind: "dropped", error }),
    );

  let login: Login = { state: "starting", startedAt: deps.clock() };
  for (;;) {
    const done = await Promise.race([exited, sleep(deps.pollMs).then(() => null)]);
    const prompted: Login = stepLogin(provider, login, { kind: "output", text: head, at: deps.clock() });
    if (prompted.state === "waiting" && login.state === "starting") {
      const { url, userCode, expiresAt } = prompted;
      if (await markLoginWaiting(deps.db, id, { url, userCode, expiresAt })) deps.log("login waiting", { login: id, provider, expiresAt: expiresAt.toISOString() });
      else login = { state: "cancelled" };
    }
    if (login.state === "starting") login = prompted;
    if (done && (login.state === "starting" || login.state === "waiting")) return finish(deps, { id, provider, actor, sandboxId }, login, done, output);
    const row = await getLogin(deps.db, id);
    login = stepLogin(provider, login, row?.state === "cancelled" ? { kind: "cancelled" } : { kind: "tick", at: deps.clock() });
    if (login.state !== "starting" && login.state !== "waiting") {
      stop.abort();
      if (login.state === "failed" || login.state === "expired") await endLogin(deps.db, id, login.state, login.error);
      return login;
    }
  }
}

type At = { id: string; provider: LoginProviderId; actor: ActorId; sandboxId: SandboxId };

async function finish(deps: LoginDeps, at: At, login: Login, done: Exited, output: string): Promise<Login> {
  if (done.kind === "dropped") return login.state === "waiting" ? watchForLoginFile(deps, at, login, done.error) : settle(deps, at, login, droppedEvent(done.error), null);
  const loginFile = done.code === 0 ? await readLoginFile(deps, at.sandboxId, at.provider) : null;
  return settle(deps, at, login, { kind: "exit", code: done.code, loginFile, lastLine: lastLineOf(output), at: deps.clock() }, loginFile);
}

const droppedEvent = (error: unknown): LoginEvent => ({ kind: "crashed", error: `The sign-in connection dropped (${String(error)}). Start it again.` });

async function watchForLoginFile(deps: LoginDeps, at: At, login: Login, error: unknown): Promise<Login> {
  deps.log("the sign-in stream dropped; watching for the login file", { login: at.id, provider: at.provider, error: String(error) });
  for (;;) {
    const running = await runnerAlive(deps, at.sandboxId);
    const loginFile = await readLoginFile(deps, at.sandboxId, at.provider);
    if (loginFile) return settle(deps, at, login, { kind: "exit", code: 0, loginFile, lastLine: "", at: deps.clock() }, loginFile);
    if (!running) return settle(deps, at, login, droppedEvent(error), null);
    const row = await getLogin(deps.db, at.id);
    const event: LoginEvent = row?.state === "cancelled" ? { kind: "cancelled" } : { kind: "tick", at: deps.clock() };
    if (stepLogin(at.provider, login, event).state !== "waiting") return settle(deps, at, login, event, null);
    await sleep(deps.pollMs);
  }
}

async function settle(deps: LoginDeps, at: At, login: Login, event: LoginEvent, loginFile: string | null): Promise<Login> {
  const next = stepLogin(at.provider, login, event);
  if (next.state === "approved" && loginFile) {
    const saved = await approveLogin(deps.db, deps.keys, at.id, loginFile, at.actor, deps.clock());
    return saved ? next : { state: "cancelled" };
  }
  if (next.state === "failed" || next.state === "expired") await endLogin(deps.db, at.id, next.state, next.error);
  return next;
}

async function runnerAlive(deps: LoginDeps, sandboxId: SandboxId): Promise<boolean> {
  try {
    return (await deps.sandboxes.exec(sandboxId, "pgrep -u runner >/dev/null")).exitCode !== 1;
  } catch {
    return sandboxStillUp(deps, sandboxId);
  }
}

const SANDBOX_DOWN = new Set(["terminated", "errored"]);

async function sandboxStillUp(deps: LoginDeps, sandboxId: SandboxId): Promise<boolean> {
  try {
    return !SANDBOX_DOWN.has((await deps.sandboxes.get(sandboxId)).status);
  } catch (error) {
    return (error as { statusCode?: number }).statusCode !== 404;
  }
}

async function readLoginFile(deps: LoginDeps, sandboxId: SandboxId, provider: LoginProviderId): Promise<string | null> {
  try {
    const text = new TextDecoder().decode(await deps.sandboxes.readFile(sandboxId, LOGIN_SPECS[provider].loginFile)).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
