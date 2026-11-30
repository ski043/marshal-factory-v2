"use client";

import { AlertTriangleIcon, GitPullRequestIcon, MoonIcon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { LocalTime } from "@/components/local-time";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { LensAnswer, LensProblem, LensRead } from "../../lens/client";

export type PrLink = { number: number; url: string };

interface ProblemText {
  title: string;
  body: string;
  /** Pressing Refresh may give a different answer. */
  retry: boolean;
  /** The PR is where the change can still be read. */
  showPr: boolean;
  tone: "muted" | "warning" | "destructive";
}

const PROBLEM: Record<LensProblem, ProblemText> = {
  no_sandbox: { title: "No sandbox to read", body: "This attempt has no sandbox yet, or no longer has one.", retry: true, showPr: true, tone: "muted" },
  expired: { title: "The sandbox has expired", body: "Its kept window is over, so the work tree is gone.", retry: false, showPr: true, tone: "muted" },
  timeout: { title: "The sandbox is waking. Press Refresh.", body: "A suspended sandbox resumes on the first read. That read ran past its time limit.", retry: true, showPr: false, tone: "warning" },
  unreachable: { title: "Could not read the sandbox", body: "The sandbox answered with something the reader could not use.", retry: true, showPr: false, tone: "destructive" },
  network: { title: "The request did not finish", body: "Check the connection, then press Refresh.", retry: true, showPr: false, tone: "destructive" },
  role: { title: "Sign in as the owner", body: "Only the owner may read this sandbox.", retry: false, showPr: false, tone: "destructive" },
  bad_request: { title: "The request was refused", body: "The page asked for something the route does not accept.", retry: false, showPr: false, tone: "destructive" },
  not_found: { title: "This file is not in the work tree", body: "The agent deleted or moved it.", retry: true, showPr: false, tone: "muted" },
  not_a_file: { title: "Not a file", body: "This path is a directory or a special file.", retry: false, showPr: false, tone: "muted" },
  binary: { title: "Binary file, not shown", body: "The file holds a NUL byte, so it is not displayed as text.", retry: false, showPr: false, tone: "muted" },
  outside_workspace: { title: "This path leads outside the workspace", body: "A link that resolves outside the work tree is not read.", retry: false, showPr: false, tone: "destructive" },
};

export const NOT_IN_BASE = { title: "This file is not in the base", body: "The agent added it." };

export function ProblemNotice({
  refusal,
  detail,
  pr,
  refresh,
  action,
  wording,
}: {
  refusal: LensProblem;
  detail: string;
  pr?: PrLink | null;
  refresh?: { loading: boolean; onRefresh: () => void };
  action?: ReactNode;
  wording?: { title: string; body: string };
}) {
  const text = { ...PROBLEM[refusal], ...wording };
  const Icon = refusal === "timeout" ? MoonIcon : AlertTriangleIcon;
  return (
    <div role="status" className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center text-balance">
      <div className={cn("flex size-8 items-center justify-center rounded-lg bg-muted", text.tone === "warning" && "text-warning", text.tone === "destructive" && "text-destructive")}>
        <Icon aria-hidden className="size-4" />
      </div>
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-sm font-medium">{text.title}</p>
        <p className="text-xs text-muted-foreground">{text.body}</p>
        {text.showPr && pr ? <p className="text-xs text-muted-foreground">Its pull request holds what was pushed.</p> : null}
        {text.tone === "destructive" && detail ? <p className="font-mono text-[11px] break-words text-muted-foreground/80">{detail}</p> : null}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {text.showPr && pr ? (
          <a href={pr.url} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
            <GitPullRequestIcon data-icon="inline-start" />
            PR #{pr.number}
          </a>
        ) : null}
        {action}
        {text.retry && refresh ? <RefreshButton {...refresh} /> : null}
      </div>
    </div>
  );
}

export function RefreshButton({ loading, onRefresh }: { loading: boolean; onRefresh: () => void }) {
  return (
    <Button variant="outline" size="sm" className="press" disabled={loading} onClick={onRefresh}>
      <RefreshCwIcon data-icon="inline-start" className={cn(loading && "animate-spin")} />
      Refresh
    </Button>
  );
}

export function ReadAt({ answer }: { answer: LensAnswer<unknown> | null }) {
  if (!answer?.ok) return null;
  return (
    <span className="text-xs text-muted-foreground">
      Read at <LocalTime iso={answer.takenAt} className="font-mono tabular-nums" />
    </span>
  );
}

/** Every byte under this frame came from the sandbox, and reaches the page as React text only. */
export function Untrusted({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <section aria-label="Sandbox output, untrusted" className={cn("flex flex-col gap-2", className)}>
      <p aria-hidden className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground/80 uppercase">
        <ShieldAlertIcon className="size-3" />
        Sandbox output, untrusted
      </p>
      {children}
    </section>
  );
}

export function LensSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2" aria-busy aria-label="Reading the sandbox">
      <p className="text-xs text-muted-foreground">Reading the sandbox. A suspended sandbox wakes first.</p>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-5" style={{ width: `${55 + ((i * 37) % 45)}%` }} />
      ))}
    </div>
  );
}

/** The answer to show: the new one, or the previous one while a Refresh runs. */
export const shown = <T,>(read: LensRead<T> | null): LensAnswer<T> | null => (read === null ? null : read.phase === "done" ? read.answer : read.last);
export const isLoading = (read: LensRead<unknown> | null) => read === null || read.phase === "loading";
