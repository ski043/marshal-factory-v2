import { type SandboxId, SandboxGroupId, SnapshotId } from "@factory/core";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { PodmanSandboxApi, podmanSandboxRoot } from "./podman-api";
import { SandboxClient } from "./client";

const probe = (args: string[]) => spawnSync("podman", args, { stdio: "ignore" }).status === 0;
const available = probe(["info"]) && probe(["image", "exists", "localhost/factory-sandbox-base:local"]);
// Each podman call is a process spawn; the lifecycle below needs well over the 5 s default.
const it = (name: string, fn: () => Promise<void>) => (available ? test : test.skip)(name, fn, 60_000);

function fake(over: Partial<PodmanSandboxApi> = {}) {
  const api = new PodmanSandboxApi({ root: podmanSandboxRoot(), ...over });
  return { api, client: new SandboxClient(api, { pollMs: 50 }) };
}

it("runs a sandbox end to end: create, exec, files, list, terminate", async () => {
  const { client } = fake();
  let id: SandboxId | undefined;
  try {
    const sandbox = await client.create({
      groupId: SandboxGroupId.parse("sbg-local000000000000000"),
      name: "probe-podman",
      source: { kind: "base-image" },
      networkPolicy: { type: "allow-all" },
      env: { PROBE_VAR: "hello-podman" },
    });
    id = sandbox.id;
    expect(sandbox.status).toBe("running");
    expect(sandbox.name).toBe("probe-podman");

    expect((await client.exec(id, "echo $PROBE_VAR")).stdout.trim()).toBe("hello-podman");
    expect((await client.exec(id, "runuser -u runner -- id -un")).stdout.trim()).toBe("runner");
    expect((await client.exec(id, "opencode --version")).stdout).toContain("opencode");

    const bytes = new Uint8Array([0, 1, 2, 250, 251, 10]);
    await client.writeFile(id, "/workspace/probe.bin", bytes);
    expect([...(await client.readFile(id, "/workspace/probe.bin"))]).toEqual([...bytes]);
    await expect(client.readFile(id, "/workspace/nope.bin")).rejects.toMatchObject({ statusCode: 404 });

    const listed = await client.listFirstPage({ name: "probe-podman" });
    expect(listed.map((entry) => entry.id)).toEqual([id]);

    expect(await client.getSnapshot(SandboxGroupId.parse("sbg-local000000000000000"), SnapshotId.parse("snp-local"))).toMatchObject({
      status: "available",
    });
    await expect(client.snapshot(id, { name: "x", ttlSeconds: 60 })).rejects.toThrow("no snapshots");
  } finally {
    if (id) await client.terminate(id);
  }
  await expect(client.get(id)).rejects.toMatchObject({ statusCode: 404 });
});

it("a timed-out exec aborts instead of hanging", async () => {
  const { client } = fake();
  const sandbox = await client.create({
    groupId: SandboxGroupId.parse("sbg-local000000000000000"),
    name: "probe-timeout",
    source: { kind: "base-image" },
    networkPolicy: { type: "allow-all" },
  });
  try {
    await expect(client.exec(sandbox.id, "sleep 30", { timeoutMs: 300 })).rejects.toMatchObject({ name: "CallTimedOut" });
  } finally {
    await client.terminate(sandbox.id);
  }
});

it("a second process over the same root adopts the sandbox", async () => {
  const root = podmanSandboxRoot();
  const first = new SandboxClient(new PodmanSandboxApi({ root }), { pollMs: 50 });
  const sandbox = await first.create({
    groupId: SandboxGroupId.parse("sbg-local000000000000000"),
    name: "probe-adopt",
    source: { kind: "base-image" },
    networkPolicy: { type: "allow-all" },
  });
  try {
    const second = new SandboxClient(new PodmanSandboxApi({ root }), { pollMs: 50 });
    expect((await second.get(sandbox.id)).name).toBe("probe-adopt");
    expect((await second.exec(sandbox.id, "echo adopted")).stdout.trim()).toBe("adopted");
  } finally {
    await first.terminate(sandbox.id);
  }
});
