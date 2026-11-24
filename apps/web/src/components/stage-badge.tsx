import type { Stage } from "@factory/core";
import { Badge } from "@/components/ui/badge";

const VARIANT: Record<Stage, "default" | "secondary" | "destructive" | "outline"> = {
  queued: "secondary",
  triage: "outline",
  investigating: "outline",
  implementing: "outline",
  verifying: "outline",
  pr: "default",
  waiting: "secondary",
  merged: "default",
  failed: "destructive",
};

export function StageBadge({ stage }: { stage: Stage }) {
  return <Badge variant={VARIANT[stage]}>{stage === "pr" ? "PR" : stage}</Badge>;
}
