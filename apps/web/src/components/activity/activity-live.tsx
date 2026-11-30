"use client";

import { useRouter } from "next/navigation";
import { useRef } from "react";
import type { ActivityFrame } from "../../live/activity-stream";
import { useEventSource } from "../../live/use-event-source";

/** Re-renders the first page when a newer human fact lands than the one it was rendered with. */
export function ActivityLive({ newest }: { newest: number }) {
  const router = useRouter();
  const shown = useRef(newest);
  useEventSource(
    "activity",
    () => "/api/activity/stream",
    (data) => {
      const frame = JSON.parse(data) as ActivityFrame;
      if (frame.newest <= shown.current) return;
      shown.current = frame.newest;
      router.refresh();
    },
  );
  return null;
}
