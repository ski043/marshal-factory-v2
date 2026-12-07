import { BASE_BUILD_MAX_FAILURES } from "@factory/core";
import type { BaseSnapshotOverview } from "@factory/db";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { buildBaseSnapshotAgain } from "../app/(dashboard)/base-snapshot-actions";
import { LocalTime } from "./local-time";

const NEEDED = "Jobs and subscription sign-ins need it.";

type Shown = { state: "not_started" | "building" | "ready" | "failed" | "exhausted"; badge: ReactNode; description: ReactNode; body?: ReactNode };

function shownOf(overview: BaseSnapshotOverview | null): Shown {
  if (!overview) return { state: "not_started", badge: <Badge variant="outline">Not started</Badge>, description: `${NEEDED} Reconcile starts the first build within a minute.` };
  const { state, newest } = overview;
  switch (state.kind) {
    case "ready":
      return { state: "ready", badge: <Badge>Ready</Badge>, description: newest.status === "ready" ? <>Ready since <LocalTime iso={newest.finishedAt.toISOString()} />.</> : "Ready." };
    case "building":
      return { state: "building", badge: <Badge variant="secondary">Building</Badge>, description: <>Building since <LocalTime iso={newest.startedAt.toISOString()} />. {NEEDED}</> };
    case "missing":
      return {
        state: newest.status === "failed" ? "failed" : "not_started",
        badge: newest.status === "failed" ? <Badge variant="destructive">Failed</Badge> : <Badge variant="outline">Not started</Badge>,
        description: `${NEEDED} Reconcile starts build ${state.failures + 1} of ${BASE_BUILD_MAX_FAILURES} within a minute.`,
        body: newest.status === "failed" ? <BuildError error={newest.error} /> : undefined,
      };
    case "exhausted":
      return {
        state: "exhausted",
        badge: <Badge variant="destructive">Failed</Badge>,
        description: `${state.failures} builds failed in a row, so reconcile stopped retrying. ${NEEDED}`,
        body: (
          <>
            {newest.status === "failed" ? <BuildError error={newest.error} /> : null}
            <form action={buildBaseSnapshotAgain}>
              <Button type="submit" variant="outline" size="sm">
                Build again
              </Button>
            </form>
          </>
        ),
      };
  }
}

function BuildError({ error }: { error: string }) {
  return <pre className="max-h-32 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words">{error}</pre>;
}

const NOTICE = { started: "The build started.", not_started: "The build could not start. Try again." } as const;

export function BaseSnapshotCard({ overview, notice }: { overview: BaseSnapshotOverview | null; notice: keyof typeof NOTICE | null }) {
  const shown = shownOf(overview);
  return (
    <Card size="sm" data-base-snapshot={shown.state}>
      <CardHeader>
        <CardTitle>Base sandbox snapshot</CardTitle>
        <CardDescription>{shown.description}</CardDescription>
        <CardAction>{shown.badge}</CardAction>
      </CardHeader>
      {shown.body || notice ? (
        <CardContent className="flex flex-col gap-3">
          {shown.body}
          {notice ? (
            <p role="status" className="text-xs text-muted-foreground">
              {NOTICE[notice]}
            </p>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}
