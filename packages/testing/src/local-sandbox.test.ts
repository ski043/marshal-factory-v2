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

test("concurrent creates from separate processes all survive in a shared root", async () => {
  const root = mkdtempSync(`${tmpdir()}/local-sandbox-shared-`);
  roots.push(root);
  const module = new URL("./local-sandbox.ts", import.meta.url).pathname;
  const script = `import { LocalSandboxApi } from ${JSON.stringify(module)}; const api = new LocalSandboxApi({}, { root: ${JSON.stringify(root)} }); for (let i = 0; i < 5; i++) await api.create({}); api.dispose();`;
  const runs = Array.from({ length: 8 }, () => Bun.spawn(["bun", "-e", script], { env: { ...process.env }, stderr: "inherit" }));
  expect(await Promise.all(runs.map((run) => run.exited))).toEqual(Array(8).fill(0));
  const api = new LocalSandboxApi({}, { root });
  expect(await api.list()).toHaveLength(40);
  api.dispose();
});

test("listing a shared root while other processes terminate sandboxes never fails on a vanished entry", async () => {
  const root = mkdtempSync(`${tmpdir()}/local-sandbox-shared-`);
  roots.push(root);
  const api = new LocalSandboxApi({}, { root });
  const ids = await Promise.all(Array.from({ length: 200 }, async () => (await api.create({})).id));
  const module = new URL("./local-sandbox.ts", import.meta.url).pathname;
  const terminator = Bun.spawn(["bun", "-e", `import { LocalSandboxApi } from ${JSON.stringify(module)}; const api = new LocalSandboxApi({}, { root: ${JSON.stringify(root)} }); for (const id of ${JSON.stringify(ids)}) await api.terminate(id); api.dispose();`], { env: { ...process.env }, stderr: "inherit" });
  let done = false;
  const exited = terminator.exited.finally(() => (done = true));
  let listings = 0;
  while (!done) {
    await api.list();
    listings++;
    await Bun.sleep(0);
  }
  expect(await exited).toBe(0);
  expect(listings).toBeGreaterThan(0);
  expect(await api.list()).toHaveLength(0);
  api.dispose();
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

test("the deadline reaches the command's children, as coreutils timeout signals the whole process group", async () => {
  const api = new LocalSandboxApi();
  try {
    const { id } = await api.create({});
    const marker = `${api.root}/child-survived`;
    let code = -1;
    for await (const event of await api.exec(id, `timeout -k 1 1 bash -c 'sleep 3 && touch ${marker} & wait'`)) if (event.type === "exit") code = event.exit_code;
    expect(code).toBe(124);
    await Bun.sleep(3_000);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    api.dispose();
  }
}, 10_000);

test("a TERM sent to timeout reaches the command's group, so stopping the caller stops the command", async () => {
  const api = new LocalSandboxApi();
  try {
    const { id } = await api.create({});
    const marker = `${api.root}/child-survived`;
    let out = "";
    for await (const event of await api.exec(id, `timeout 30 bash -c 'sleep 3 && touch ${marker} & wait' & sleep 0.5; kill -TERM $!; wait $!; echo "exit=$?"`)) if (event.type === "output") out += event.data;
    expect(out).toContain("exit=143");
    await Bun.sleep(3_000);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    api.dispose();
  }
}, 10_000);

test("a command that ignores TERM past its wall time is killed after the grace, and timeout ends 137 as coreutils does", async () => {
  const api = new LocalSandboxApi();
  try {
    const { id } = await api.create({});
    const marker = `${api.root}/survived`;
    const started = Date.now();
    let code = -1;
    for await (const event of await api.exec(id, `timeout -k 1 1 perl -e '$SIG{TERM} = "IGNORE"; sleep 4; open(my $f, ">", "${marker}")'`)) if (event.type === "exit") code = event.exit_code;
    expect(code).toBe(137);
    expect(Date.now() - started).toBeLessThan(3_500);
    await Bun.sleep(3_000);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    api.dispose();
  }
}, 10_000);
