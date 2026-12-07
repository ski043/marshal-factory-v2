import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { LocalSandboxApi } from "./local-sandbox";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function stdoutOf(api: LocalSandboxApi, id: string, command: string): Promise<string> {
  let out = "";
  for await (const event of await api.exec(id, command)) if (event.type === "output" && event.stream === "stdout") out += event.data;
  return out;
}

test("a sandbox created in a shared root is found, run in and terminated by a later instance, and the root outlives both", async () => {
  const root = mkdtempSync(`${tmpdir()}/local-sandbox-shared-`);
  roots.push(root);
  const first = new LocalSandboxApi({}, { root });
  const { id } = await first.create({ name: "job-1", env: { MARK: "from-first" } });
  first.dispose();

  const second = new LocalSandboxApi({}, { root });
  expect((await second.get(id)).name).toBe("job-1");
  expect((await second.list({ name: "job-1" })).map((entry) => entry.sandbox.id)).toEqual([id]);
  expect(await stdoutOf(second, id, "echo $MARK")).toBe("from-first\n");
  await second.terminate(id);
  second.dispose();

  const third = new LocalSandboxApi({}, { root });
  await expect(third.get(id)).rejects.toMatchObject({ statusCode: 404 });
  third.dispose();
  expect(existsSync(root)).toBe(true);
});

test("an instance sees a sandbox another live instance created after it started", async () => {
  const root = mkdtempSync(`${tmpdir()}/local-sandbox-shared-`);
  roots.push(root);
  const early = new LocalSandboxApi({}, { root });
  const late = new LocalSandboxApi({}, { root });
  const { id } = await late.create({});
  expect((await early.get(id)).id).toBe(id);
  early.dispose();
  late.dispose();
});

test("an instance without a root removes its temporary directory on dispose", () => {
  const api = new LocalSandboxApi();
  expect(existsSync(api.root)).toBe(true);
  api.dispose();
  expect(existsSync(api.root)).toBe(false);
});

test("a command past its wall time ends with 124 through timeout, the shim on macOS", async () => {
  const api = new LocalSandboxApi();
  try {
    const { id } = await api.create({});
    let code = -1;
    for await (const event of await api.exec(id, "timeout -k 1 1 sleep 5")) if (event.type === "exit") code = event.exit_code;
    expect(code).toBe(124);
  } finally {
    api.dispose();
  }
});
