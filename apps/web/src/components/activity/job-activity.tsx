"use client";

import type { Activity } from "@factory/events";
import { ActivityList } from "./activity-list";

export function JobActivity({ activity }: { activity: readonly Activity[] }) {
  if (activity.length === 0) return <p className="py-6 text-center text-sm text-muted-foreground">No activity yet.</p>;
  return <ActivityList entries={activity.toReversed()} label="Job activity" />;
}
