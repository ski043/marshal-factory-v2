import { jobId, type JobId, type RepoFullName, type TaskStarter, type TurnState } from "@factory/core";
import { type Claimed, claimJob, type Db, reviveTurn, schema } from "@factory/db";
import { TASK_MAX } from "@factory/events";
import { and, countDistinct, inArray, ne } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";

export const NewJobForm = z.object({
  submissionId: z.uuid(),
  task: z.string().trim().min(1, "Describe the task first.").max(TASK_MAX, `Keep the task to ${TASK_MAX.toLocaleString("en-US")} characters or fewer.`),
});
export type NewJobForm = z.infer<typeof NewJobForm>;

export interface StartJobDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  repo: RepoFullName;
  maxRunning: number;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

function externalIdOf(submissionId: string, task: string): string {
  const hex = createHash("sha256").update(`${submissionId}\n${task}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export const MAX_RUNNING_SETTING = "FACTORY_MAX_RUNNING_JOBS";
export const DEFAULT_MAX_RUNNING = 3;

export function maxRunningJobs(env: Record<string, string | undefined>): number {
  const value = Number(env[MAX_RUNNING_SETTING]);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_RUNNING;
}

const LIVE_TURNS: TurnState[] = ["pending", "running"];

/** Jobs with a turn still pending or running, other than `except`. A soft limit: two starts in the same instant can both pass. */
export async function runningJobs(db: Db, except: JobId): Promise<number> {
  const [row] = await db
    .select({ jobs: countDistinct(schema.turns.job) })
    .from(schema.turns)
    .where(and(inArray(schema.turns.state, LIVE_TURNS), ne(schema.turns.job, except)));
  return row?.jobs ?? 0;
}

export type AtCapacity = { kind: "at_capacity"; running: number; max: number };

export const capacityError = ({ running, max }: AtCapacity) =>
  `${running} jobs are already running, and this factory runs at most ${max} at once (${MAX_RUNNING_SETTING}). Wait for one to finish, or raise the limit.`;

export async function capacityFor(db: Db, job: JobId, max: number): Promise<AtCapacity | null> {
  const running = await runningJobs(db, job);
  return running >= max ? { kind: "at_capacity", running, max } : null;
}

export async function startJob(deps: StartJobDeps, owner: { githubLogin: string }, form: NewJobForm): Promise<{ kind: "claimed"; claimed: Claimed } | AtCapacity> {
  const externalId = externalIdOf(form.submissionId, form.task);
  const full = await capacityFor(deps.db, jobId("dashboard", externalId), deps.maxRunning);
  if (full) return full;
  const claimed = await claimJob(deps.db, { source: "dashboard", externalId, task: form.task, repo: deps.repo, claimedBy: owner.githubLogin });
  try {
    await reviveTurn(deps.db, await deps.tasks(), claimed.turn);
  } catch (error) {
    (deps.log ?? console.error)("the first run did not start; the job page offers Resume", { job: claimed.job, error: String(error) });
  }
  return { kind: "claimed", claimed };
}

export const jobPath = (job: string) => `/jobs/${encodeURIComponent(job)}`;
