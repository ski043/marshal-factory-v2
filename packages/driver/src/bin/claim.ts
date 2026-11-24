import { execFileSync } from "node:child_process";
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DRIVER_PROTOCOL, Owner, type TurnPaths } from "../protocol";

export interface ProcessIdentity {
  start_ticks: number;
  boot_id: string;
}

/** Null when no such process runs, or it is a zombie: a SIGKILLed driver whose parent never reaped it is dead. */
export const identify: (pid: number) => ProcessIdentity | null = process.platform === "linux" ? procIdentity : psIdentity;

function procIdentity(pid: number): ProcessIdentity | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  } catch {
    return null;
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (fields[0] === "Z" || fields[0] === "X") return null;
  return { start_ticks: Number(fields[19]), boot_id: readFileSync("/proc/sys/kernel/random/boot_id", "latin1").trim() };
}

// Tests run the real driver on macOS, which has no /proc. lstart is read in UTC, since bun test and node disagree on the local zone.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
let darwinBoot: string | undefined;
function psIdentity(pid: number): ProcessIdentity | null {
  let out: string;
  try {
    const env = { ...process.env, TZ: "UTC", LC_ALL: "C" };
    out = execFileSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
  const [state = "", , month = "", day = "", time = "", year = ""] = out.split(/\s+/);
  if (state.startsWith("Z")) return null;
  const [h = 0, m = 0, s = 0] = time.split(":").map(Number);
  darwinBoot ??= execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }).trim();
  return { start_ticks: Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), h, m, s) / 1000, boot_id: darwinBoot };
}

export function selfOwner(now: Date): Owner {
  const self = identify(process.pid);
  if (!self) throw new Error(`cannot read the identity of my own pid ${process.pid}`);
  return { pid: process.pid, ...self, protocol: DRIVER_PROTOCOL, started_at: now.toISOString() };
}

const isAlive = (owner: Owner) => {
  const now = identify(owner.pid);
  return now !== null && now.start_ticks === owner.start_ticks && now.boot_id === owner.boot_id;
};

/** One driver per turn, ever: link(2) fails with EEXIST for every claimant but the first, and owner.json is never removed. */
export function claimTurn(paths: TurnPaths, self: Owner): "claimed" | "taken" {
  const draft = `${paths.owner}.${self.pid}`;
  writeFileSync(draft, JSON.stringify(self), { mode: 0o644 });
  try {
    linkSync(draft, paths.owner);
    return "claimed";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "taken";
    throw error;
  } finally {
    rmSync(draft, { force: true });
  }
}

export type OwnerState = { kind: "absent" } | { kind: "alive"; owner: Owner } | { kind: "dead"; owner: Owner };

export function ownerState(paths: TurnPaths): OwnerState {
  let raw: string;
  try {
    raw = readFileSync(paths.owner, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  const owner = Owner.parse(JSON.parse(raw));
  return isAlive(owner) ? { kind: "alive", owner } : { kind: "dead", owner };
}
