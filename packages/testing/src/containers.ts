import { spawnSync } from "node:child_process";

export const TEST_CONTAINER_LABEL = "software-factory-test";
const OWNER_LABEL = `${TEST_CONTAINER_LABEL}.owner`;
/** A container from before owners were labeled is swept once it is older than any test run. */
const UNOWNED_MAX_AGE_MS = 2 * 60 * 60_000;

export function docker(args: string[], unavailable = "Tests need a running Docker."): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`${unavailable}\ndocker ${args.join(" ")}: ${result.error?.message ?? (result.stderr.trim() || `exit ${result.status}, signal ${result.signal}`)}`);
  return result.stdout.trim();
}

/** A process is named by its pid and start time, so a reused pid does not keep a dead run's containers. The start time is read in one zone and locale, so every run reads the same key for a process. */
function processKey(pid: number): string | null {
  const started = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.trim().replace(/\s+/g, " ");
  return started ? `${pid}@${started}` : null;
}

let owner: string | undefined;

function ownThisProcess(): string {
  if (owner) return owner;
  owner = processKey(process.pid) ?? String(process.pid);
  sweepAbandonedTestContainers();
  return owner;
}

/** One `docker ps` line for a test container: its id, its owner label, and when it was created. */
export interface ListedContainer {
  id: string;
  ownedBy: string;
  createdAt: string;
}

export function isAbandoned(container: ListedContainer, now: number, ownerAlive: (ownedBy: string) => boolean): boolean {
  if (container.ownedBy) return !ownerAlive(container.ownedBy);
  const [day, time, zone] = container.createdAt.split(" ");
  const created = Date.parse(`${day}T${time}${zone?.replace(/(\d\d)$/, ":$1")}`);
  return Number.isFinite(created) && now - created > UNOWNED_MAX_AGE_MS;
}

const ownerAlive = (ownedBy: string) => processKey(Number(ownedBy.split("@")[0])) === ownedBy;

/**
 * Removes the test containers whose owning process is gone. A run killed together with its child processes takes the
 * reaper down with it, so the next run is what removes its containers.
 */
export function sweepAbandonedTestContainers(): string[] {
  const listed = spawnSync("docker", ["ps", "-a", "--filter", `label=${TEST_CONTAINER_LABEL}`, "--format", `{{.ID}}\t{{.Label "${OWNER_LABEL}"}}\t{{.CreatedAt}}`], { encoding: "utf8" });
  if (listed.status !== 0) return [];
  const now = Date.now();
  const abandoned = listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((line): ListedContainer => {
      const [id = "", ownedBy = "", createdAt = ""] = line.split("\t");
      return { id, ownedBy, createdAt };
    })
    .filter((container) => isAbandoned(container, now, ownerAlive))
    .map((container) => container.id);
  if (abandoned.length > 0) spawnSync("docker", ["rm", "-f", "-v", ...abandoned], { stdio: "ignore" });
  return abandoned;
}

/**
 * Starts a detached container for this test process: `args` follow `docker run -d --rm`. The container is labeled with its
 * owner and removed by a reaper once the process is gone, however it ended, and otherwise by the next run's sweep.
 */
export function runTestContainer(args: string[], unavailable?: string): string {
  const ownedBy = ownThisProcess();
  const id = docker(["run", "-d", "--rm", "--label", `${TEST_CONTAINER_LABEL}=1`, "--label", `${OWNER_LABEL}=${ownedBy}`, ...args], unavailable);
  // bun test emits no exit event, so a reaper removes the container once this process is gone. It is forked twice because
  // bun kills every process a file spawned when one of its tests times out, and a tree kill follows parent pids.
  spawnSync("sh", ["-c", `(trap '' INT HUP; while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f -v ${id}) </dev/null >/dev/null 2>&1 &`], { stdio: "ignore" });
  return id;
}

export function removeTestContainer(id: string): void {
  spawnSync("docker", ["rm", "-f", "-v", id], { stdio: "ignore" });
}

export function publishedPort(id: string, containerPort: string): number {
  return Number(docker(["port", id, containerPort]).split("\n")[0]?.split(":").at(-1));
}
