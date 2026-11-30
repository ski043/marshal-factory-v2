export const JOB_TABS = ["timeline", "diff", "files", "command", "activity"] as const;
export type JobTab = (typeof JOB_TABS)[number];

export const jobTabOf = (value: unknown): JobTab => JOB_TABS.find((tab) => tab === value) ?? "timeline";
