import { HourglassIcon } from "lucide-react";

export function WaitingForSlot() {
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <HourglassIcon aria-hidden className="size-3 shrink-0" />
      Waiting for a slot
    </span>
  );
}
