"use client";

import type { No } from "@factory/core";
import { useActorName } from "@/components/activity/actor-names";
import { cn } from "@/lib/utils";
import { noText } from "../../jobs/refusals";

/** Why a control is disabled: jobActions' No, with the driver named when it is held_by or not_driver. */
export function Reason({ no, className }: { no: No; className?: string }) {
  const name = useActorName(no.by ?? "");
  return <p className={cn("text-xs text-pretty text-muted-foreground", className)}>{noText(no, no.by ? name : null)}</p>;
}
