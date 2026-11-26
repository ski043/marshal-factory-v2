import { HourglassIcon } from "lucide-react";

/** A claimed job with no turn yet: every slot under FACTORY_MAX_RUNNING_JOBS is taken. */
export function WaitingForSlot() {
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <HourglassIcon aria-hidden className="size-3 shrink-0" />
      Waiting for a slot
    </span>
  );
}
