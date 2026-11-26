export const JOB_CRASH_POINTS = ["after-dispatch", "after-revive-pr", "after-release"] as const;
export type JobCrashPoint = (typeof JOB_CRASH_POINTS)[number];

export type JobCrashHook = (point: JobCrashPoint) => void | Promise<void>;

export const noJobCrash: JobCrashHook = () => {};

/** Each point follows its step's fact, so the retry that reloads never reaches it again and a self-kill fires once. */
export function jobCrashAt(spec: string): JobCrashHook {
  const point = JOB_CRASH_POINTS.find((p) => p === spec);
  if (!point) throw new Error(`crashAt ${JSON.stringify(spec)} must be one of ${JOB_CRASH_POINTS.join(", ")}`);
  return (at) => {
    if (at !== point) return;
    console.error(JSON.stringify({ level: "warn", msg: "crashAt: SIGKILL", point: at }));
    process.kill(process.pid, "SIGKILL");
  };
}
