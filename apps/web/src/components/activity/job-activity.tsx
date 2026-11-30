"use client";

import type { Activity } from "@factory/events";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActivityList } from "./activity-list";

const SHOWN = 5;

/** The job's own activity, newest first: the same fold /activity shows, over this job's live feed. */
export function JobActivity({ activity }: { activity: readonly Activity[] }) {
  const [all, setAll] = useState(false);
  if (activity.length === 0) return null;
  const newest = [...activity].reverse();
  const shown = all ? newest : newest.slice(0, SHOWN);
  return (
    <section aria-labelledby="job-activity" className="flex flex-col gap-1 rounded-lg border px-3 pt-2 pb-1">
      <h2 id="job-activity" className="text-xs font-medium text-muted-foreground">
        Activity
      </h2>
      <ActivityList entries={shown} label="Job activity" />
      {newest.length > SHOWN && !all ? (
        <Button type="button" variant="ghost" size="sm" className="press self-center" onClick={() => setAll(true)}>
          <ChevronDownIcon data-icon="inline-start" />
          Show all {newest.length}
        </Button>
      ) : null}
    </section>
  );
}
