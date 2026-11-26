import type { TaskStarter } from "@factory/core";

/** The tick's UTC minute names its run, so a second start in the same minute returns the first run. */
export async function tick(tasks: TaskStarter, now: Date): Promise<{ at: string; runId: string }> {
  const at = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const { runId } = await tasks.start("reconcile", [{ at }], `reconcile:${at}`);
  return { at, runId };
}
