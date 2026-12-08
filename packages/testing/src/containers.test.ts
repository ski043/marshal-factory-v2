import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { docker, isAbandoned, removeTestContainer, runTestContainer, sweepAbandonedTestContainers, TEST_CONTAINER_LABEL } from "./containers";
import { SKIP_DB_TESTS } from "./postgres";

const IMAGE = "redis:7.4-alpine";
const TIMES_OUT = fileURLToPath(new URL("../fixtures/container-outlives-a-timeout.ts", import.meta.url));
/** Each test makes several docker CLI calls, and one takes seconds when the machine is loaded. */
const DOCKER_BUDGET_MS = 60_000;
const made: string[] = [];
const ownedBy = (owner: string) => {
  const id = docker(["create", "--label", `${TEST_CONTAINER_LABEL}=1`, "--label", `${TEST_CONTAINER_LABEL}.owner=${owner}`, IMAGE]);
  made.push(id);
  return id.slice(0, 12);
};
const exists = (id: string) => spawnSync("docker", ["inspect", id], { stdio: "ignore" }).status === 0;

afterAll(() => {
  if (made.length > 0) spawnSync("docker", ["rm", "-f", "-v", ...made], { stdio: "ignore" });
});

test.skipIf(SKIP_DB_TESTS)(
  "the sweep removes test containers whose owner is gone or whose pid was reused, and keeps a live owner's",
  () => {
    const ours = runTestContainer([IMAGE, "sleep", "infinity"]);
    const exited = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
    const deadOwner = ownedBy(`${exited}@Thu Jan 1 00:00:00 1970`);
    const reusedPid = ownedBy(`${process.pid}@Thu Jan 1 00:00:00 1970`);

    const swept = sweepAbandonedTestContainers();

    expect(swept).toEqual(expect.arrayContaining([deadOwner, reusedPid]));
    expect(swept).not.toContain(ours.slice(0, 12));
    expect([exists(ours), exists(deadOwner), exists(reusedPid)]).toEqual([true, false, false]);
    removeTestContainer(ours);
    expect(exists(ours)).toBe(false);
  },
  DOCKER_BUDGET_MS,
);

test.skipIf(SKIP_DB_TESTS)(
  "a test process's container is removed after the process exits, even when a timed-out test made bun kill what the file spawned",
  async () => {
    const run = spawnSync("bun", ["test", TIMES_OUT], { encoding: "utf8" });
    const id = /container (\w+)/.exec(`${run.stdout}${run.stderr}`)?.[1];
    if (!id) throw new Error(`the fixture started no container:\n${run.stderr}`);
    made.push(id);
    for (const end = Date.now() + 20_000; exists(id) && Date.now() < end; ) await Bun.sleep(250);
    expect(exists(id), "the reaper removed the container").toBe(false);
  },
  DOCKER_BUDGET_MS,
);

test("a container without an owner label is abandoned only once it is older than any test run", () => {
  const unowned = { id: "c0ffee", ownedBy: "", createdAt: "2026-12-08 11:26:03 +0100 CET" };
  const created = Date.parse("2026-12-08T10:26:03Z");
  const alive = () => true;
  expect(isAbandoned(unowned, created + 30 * 60_000, alive)).toBe(false);
  expect(isAbandoned(unowned, created + 3 * 60 * 60_000, alive)).toBe(true);
  expect(isAbandoned({ ...unowned, ownedBy: "1@x" }, created + 3 * 60 * 60_000, alive), "an owned container follows its owner").toBe(false);
});
