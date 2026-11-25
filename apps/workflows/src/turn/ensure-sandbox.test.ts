import { AttemptNumber, JobId, RepoFullName, SandboxGroupId, type SandboxId, TurnId, type TurnProgress } from "@factory/core";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { GitHttpRepo, LocalSandboxApi } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { RepoAccess, TurnDeps } from "./deps";
import { prepareWorkspace, TokenLeft } from "./ensure-sandbox";

let api: LocalSandboxApi;
let origin: GitHttpRepo;
let sandboxes: SandboxClient;
let sandboxId: SandboxId;
let n = 0;

beforeAll(async () => {
  api = new LocalSandboxApi();
  mkdirSync(`${api.root}/workspace`);
  origin = new GitHttpRepo("demo", { "README.md": "hello\n", "src/app.ts": "export {};\n" });
  sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
  sandboxId = (await sandboxes.create({ name: "prepare", groupId: SandboxGroupId.parse("sbg-local000000000000000"), source: { kind: "base-image" }, networkPolicy: { type: "allow-all" } })).id;
});
afterAll(() => {
  api?.dispose();
  origin?.dispose();
});

const progress = (key: string): TurnProgress => ({
  job: { id: JobId.parse(`dashboard:${key}`), key, repo: RepoFullName.parse("ski043/marshal-factory-demo") },
  attempt: AttemptNumber.parse(1),
  attemptVersion: 0,
  sandbox: { state: "attached", name: key, sandboxId },
  workspace: null,
  turn: {
    id: TurnId.parse(`turn_${key}`),
    n: 1,
    kind: "start",
    prompt: "x",
    model: null,
    life: { phase: "pending" },
    ingestedSeq: 0,
    finished: null,
    sessionCostUsd: null,
    priorSessionCostUsd: null,
    prRequestSeq: null,
    prDispatched: false,
  },
});

const deps = (access: () => Promise<RepoAccess>) =>
  ({ sandboxes, workspace: { rootInSandbox: `${api.root}/workspace`, user: null }, source: { mode: "clone", access } }) as unknown as TurnDeps;

const granted = async (): Promise<RepoAccess> => ({ kind: "granted", cloneUrl: origin.cloneUrl, token: origin.token });

function filesUnder(dir: string): string[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true })].map((path) => `${dir}/${path}`);
}

test("a clone checks out the origin's main with the token, then leaves no trace of it anywhere in the workspace", async () => {
  const key = `clone-${n++}`;
  const prepared = await prepareWorkspace(deps(granted), progress(key), sandboxId);
  expect(prepared).toEqual({ kind: "prepared", path: `/workspace/${key}`, baseSha: origin.head, mode: "clone" });
  expect(origin.requests.some((r) => r.authorized), "the clone authenticated with the token").toBe(true);
  const checkout = `${api.root}/workspace/${key}`;
  expect(readFileSync(`${checkout}/README.md`, "utf8")).toBe("hello\n");
  expect(readFileSync(`${checkout}/.git/config`, "utf8")).toContain(`url = ${new URL(origin.cloneUrl).origin}/demo.git`);
  const traces = filesUnder(`${api.root}/workspace`).filter((path) => readFileSync(path).includes(origin.token));
  expect(traces, "files holding the token").toEqual([]);
  expect(JSON.stringify(await sandboxes.get(sandboxId))).not.toContain(origin.token);
});

test("a second prepare reuses the checkout and returns the same base", async () => {
  const key = `clone-${n++}`;
  const first = await prepareWorkspace(deps(granted), progress(key), sandboxId);
  writeFileSync(`${api.root}/workspace/${key}/README.md`, "edited before the fact was recorded\n");
  expect(await prepareWorkspace(deps(granted), progress(key), sandboxId)).toEqual(first);
});

test("a token found anywhere under the workspace root fails the prepare and removes the checkout", async () => {
  const key = `clone-${n++}`;
  writeFileSync(`${api.root}/workspace/.leak-${key}`, `token=${origin.token}\n`);
  try {
    await expect(prepareWorkspace(deps(granted), progress(key), sandboxId)).rejects.toBeInstanceOf(TokenLeft);
  } finally {
    writeFileSync(`${api.root}/workspace/.leak-${key}`, "");
  }
  expect(existsSync(`${api.root}/workspace/${key}`), "the checkout was removed").toBe(false);
});

test("a repo the App can't reach returns the block without touching the sandbox", async () => {
  const execs = api.execs.length;
  const blocked = await prepareWorkspace(deps(async () => ({ kind: "blocked", outcome: "failed_github_not_installed" })), progress(`clone-${n++}`), sandboxId);
  expect(blocked).toEqual({ kind: "blocked", outcome: "failed_github_not_installed" });
  expect(api.execs.length).toBe(execs);
});
