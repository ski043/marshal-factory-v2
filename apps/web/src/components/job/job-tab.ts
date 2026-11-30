export const JOB_TABS = ["timeline", "diff", "files"] as const;
export type JobTab = (typeof JOB_TABS)[number];

/** The `?tab=` of a job page; anything else opens the timeline. */
export const jobTabOf = (value: unknown): JobTab => JOB_TABS.find((tab) => tab === value) ?? "timeline";
