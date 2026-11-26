import type { Stage } from "@factory/core";

export const STAGE_META: Record<Stage, { label: string; dot: string }> = {
  queued: { label: "Queued", dot: "bg-muted-foreground/50" },
  triage: { label: "Triage", dot: "bg-sky-500" },
  investigating: { label: "Investigating", dot: "bg-violet-500" },
  implementing: { label: "Implementing", dot: "bg-blue-500" },
  verifying: { label: "Verifying", dot: "bg-amber-500" },
  pr: { label: "PR · CI", dot: "bg-indigo-500" },
  waiting: { label: "Waiting on you", dot: "bg-warning" },
  merged: { label: "Merged", dot: "bg-success" },
  failed: { label: "Failed", dot: "bg-destructive" },
};
