import { HARNESS_IDS, RepoFullName, type TaskStarter } from "@factory/core";
import { claimJob, type Db, dispatchTurn, kickJob, kickWaitingJobs, listRepos } from "@factory/db";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseSelfKill } from "../turn/crash";
import { opsPrincipal } from "./question";

export const SmokeInput = z.strictObject({
  prompt: z.string().min(1),
  model: z.string().min(1).nullish(),
  harness: z.enum(HARNESS_IDS).optional(),
  repo: RepoFullName.optional(),
  crashAt: z
    .string()
    .refine((spec) => {
      parseSelfKill(spec);
      return true;
    })
    .optional(),
  workspace: z.literal("scratch").optional(),
});

async function firstEnabledRepo(db: Db): Promise<RepoFullName> {
  const repo = (await listRepos(db)).find((row) => row.enabled);
  if (!repo) throw new Error("no enabled repo is registered; pass repo");
  return repo.fullName;
}

export async function smokeTurn(db: Db, tasks: TaskStarter, input: z.infer<typeof SmokeInput>, maxRunning: number) {
  const draft = { source: "dashboard", externalId: randomUUID(), task: input.prompt, repo: input.repo ?? (await firstEnabledRepo(db)), claimedBy: (await opsPrincipal(db)).actor, harness: input.harness ?? "claude", model: input.model ?? null } as const;
  const claimed = await claimJob(db, draft, maxRunning);
  if (!claimed.turn) {
    const kicked = await kickJob(tasks, claimed.job, { cause: "claim", id: claimed.job });
    await kickWaitingJobs(db, tasks, maxRunning, claimed.job);
    return { ...claimed, runId: null, kicked };
  }
  const ops = { ...(input.crashAt ? { crashAt: input.crashAt } : {}), ...(input.workspace ? { workspace: input.workspace } : {}) };
  const { runId } = await dispatchTurn(db, tasks, claimed.turn, { ops });
  return { ...claimed, runId };
}
