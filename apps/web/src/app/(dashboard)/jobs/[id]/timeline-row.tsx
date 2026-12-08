"use client";

import {
  AlertTriangleIcon,
  ArrowRightIcon,
  BrainIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleDotIcon,
  FilePenIcon,
  FlagIcon,
  GitPullRequestIcon,
  HandIcon,
  InfoIcon,
  ListChecksIcon,
  type LucideIcon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  SearchIcon,
  SquareIcon,
  TerminalIcon,
  UndoDotIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Who } from "@/components/activity/actor-names";
import { LocalTime } from "@/components/local-time";
import { CheckList, checksTitle } from "@/components/job/checks";
import { StageBadge } from "@/components/stage-badge";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { type ExternalSource, JobId, sourceRefOf } from "@factory/core";
import { PR_FAILURE_HINTS, PR_FAILURE_TEXT } from "@factory/events";
import { FAILURE_TEXT, formatUsd, outcomeText } from "../../../../live/format";
import type { ControlPhase, TimelineItem } from "../../../../live/timeline";
import { useNow } from "../../../../live/use-now";

type Of<K extends TimelineItem["kind"]> = Extract<TimelineItem, { kind: K }>;

const CAUSE_TEXT: Record<string, string> = { report: "reported by the agent", turn_failed: "the turn failed", pr_result: "set by the PR result", retry: "a new attempt" };

function Row({ icon: Icon, tone, at, children }: { icon: LucideIcon; tone?: "muted" | "success" | "warning" | "destructive" | undefined; at: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 py-2">
      <div className="flex w-5 shrink-0 justify-center pt-0.5">
        <Icon
          aria-hidden
          className={cn(
            "size-4",
            tone === "success" && "text-success",
            tone === "warning" && "text-warning",
            tone === "destructive" && "text-destructive",
            (tone === undefined || tone === "muted") && "text-muted-foreground",
          )}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-sm">{children}</div>
      <LocalTime iso={at} className="shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground/70 tabular-nums" />
    </div>
  );
}

function Pre({ children, label }: { children: string; label: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</span>
      <pre className="max-h-80 overflow-auto rounded-md bg-muted/70 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">{children}</pre>
    </div>
  );
}

const CONTROL_TEXT = { steer: "sent a message", interrupt: "interrupted the turn", stop: "stopped the job" } as const;

const PHASE_TEXT: Record<ControlPhase, string> = {
  recorded: "Recorded",
  delivered: "Delivered to the agent",
  applied: "Applied",
  no_turn: "No turn was running, so there was nothing to interrupt",
  superseded_by_stop: "Superseded by the stop",
  superseded_by_interrupt: "Superseded by the interrupt",
};

const SETTLED: ReadonlySet<ControlPhase> = new Set(["no_turn", "superseded_by_stop", "superseded_by_interrupt"]);

const phaseText = (control: Of<"control">["control"], phase: ControlPhase) => {
  if (phase === "no_turn" && control.kind === "steer") return "The job ended before your message reached the agent";
  if (phase === "applied") return control.appliedAs === "turn" ? "Applied as a new turn" : control.kind === "stop" ? "Stopped" : "Applied";
  return PHASE_TEXT[phase];
};

/** A control that stays recorded this long shows that the factory is behind, not that it lost the control. */
const SLOW_CONTROL_MS = 30_000;

function StillWaiting({ since }: { since: string }) {
  const now = useNow();
  if (now === null || now - Date.parse(since) <= SLOW_CONTROL_MS) return null;
  return <p className="text-xs text-muted-foreground">Still waiting for the factory; it retries every minute.</p>;
}

const THREAD: { readonly [S in ExternalSource]: string } = { github: "its GitHub issue", linear: "its Linear issue" };

function fromThread(job: string): string | null {
  const id = JobId.safeParse(job);
  const ref = id.success ? sourceRefOf(id.data) : null;
  return ref ? ` from ${THREAD[ref.source]}` : null;
}

function Control({ item, job }: { item: Of<"control">; job: string }) {
  const { control } = item;
  const phases: ControlPhase[] = SETTLED.has(control.phase) ? ["recorded", control.phase] : ["recorded", "delivered", "applied"];
  const reached = phases.indexOf(control.phase);
  const who =
    control.reason === "pr_closed" ? (
      "The PR was closed on GitHub, so the factory stopped the job"
    ) : (
      <>
        <Who actor={control.by} className="text-muted-foreground" /> {CONTROL_TEXT[control.kind]}
        {control.reason === "source" ? fromThread(job) : null}
      </>
    );
  return (
    <Row icon={control.kind === "stop" ? SquareIcon : control.kind === "interrupt" ? CircleDotIcon : MessageSquareIcon} tone={control.phase === "applied" ? "success" : "muted"} at={item.at}>
      <span className="text-muted-foreground">{who}</span>
      {control.text ? <p className="leading-relaxed break-words whitespace-pre-wrap">{control.text}</p> : null}
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs" aria-label="Control state">
        {phases.map((phase, i) => (
          <li key={phase} className={cn("flex items-center gap-1.5", i <= reached ? "text-foreground" : "text-muted-foreground/60")} aria-current={i === reached ? "step" : undefined}>
            {i > 0 ? <ArrowRightIcon aria-hidden className="size-3 text-muted-foreground/60" /> : null}
            {phaseText(control, phase)}
          </li>
        ))}
      </ol>
      {control.phase === "recorded" ? <StillWaiting since={item.at} /> : null}
    </Row>
  );
}

function DriverChange({ item }: { item: Of<"driver"> }) {
  const who = <Who actor={item.by} className="text-muted-foreground" />;
  const text =
    item.driver !== null ? (
      item.previous && item.previous !== item.by ? (
        <>
          {who} took over from <Who actor={item.previous} className="text-muted-foreground" />. The factory starts nothing on its own.
        </>
      ) : (
        <>{who} took over. The factory starts nothing on its own.</>
      )
    ) : item.previous && item.previous !== item.by ? (
      <>
        {who} handed back <Who actor={item.previous} className="text-muted-foreground" />
        &rsquo;s hold. The factory picks the job up from here.
      </>
    ) : (
      <>{who} handed back. The factory picks the job up from here.</>
    );
  return (
    <Row icon={item.driver !== null ? HandIcon : UndoDotIcon} tone="muted" at={item.at}>
      <span className="text-muted-foreground">{text}</span>
      {item.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 leading-relaxed break-words whitespace-pre-wrap">{item.note}</blockquote> : null}
    </Row>
  );
}

const TOOL_ICON: Record<string, LucideIcon> = { execute: TerminalIcon, edit: FilePenIcon, delete: FilePenIcon, move: FilePenIcon, read: SearchIcon, search: SearchIcon, fetch: SearchIcon, think: BrainIcon };

function Tool({ item }: { item: Of<"tool"> }) {
  const StatusIcon = item.status === "completed" ? CheckCircle2Icon : item.status === "failed" ? XCircleIcon : null;
  return (
    <Collapsible>
      <Row icon={TOOL_ICON[item.toolKind] ?? WrenchIcon} at={item.at}>
        <CollapsibleTrigger className="group/tool flex w-full min-w-0 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="truncate font-mono text-xs">{item.title}</span>
          {item.diffs.length > 0 ? (
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              <span className="text-success">+{item.diffs.reduce((n, d) => n + d.added, 0)}</span> <span className="text-destructive">−{item.diffs.reduce((n, d) => n + d.removed, 0)}</span>
            </span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {StatusIcon ? <StatusIcon className={cn("size-3.5", item.status === "completed" ? "text-success" : "text-destructive")} /> : <Spinner className="size-3.5 text-muted-foreground" />}
            <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform duration-150 ease-out group-data-[panel-open]/tool:rotate-90" />
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-3 pt-2">
          {item.input ? <Pre label={item.toolKind === "execute" ? "Command" : "Input"}>{item.input}</Pre> : null}
          {item.diffs.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Changed files</span>
              <ul className="flex flex-col gap-0.5 font-mono text-xs">
                {item.diffs.map((diff) => (
                  <li key={diff.path} className="flex gap-3">
                    <span className="truncate">{diff.path}</span>
                    <span className="ml-auto tabular-nums">
                      <span className="text-success">+{diff.added}</span> <span className="text-destructive">−{diff.removed}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {item.output ? <Pre label="Output">{item.output}</Pre> : null}
          {!item.input && !item.output && item.diffs.length === 0 ? <span className="text-xs text-muted-foreground">No input or output was recorded.</span> : null}
        </CollapsibleContent>
      </Row>
    </Collapsible>
  );
}

function Turn({ item }: { item: Of<"turn"> }) {
  const { mark } = item;
  switch (mark.phase) {
    case "requested":
      if (item.n === 1) {
        return (
          <Row icon={CircleDashedIcon} at={item.at}>
            <span className="text-muted-foreground">Turn {item.n} requested</span>
          </Row>
        );
      }
      return (
        <Collapsible defaultOpen>
          <Row icon={CircleDashedIcon} at={item.at}>
            <CollapsibleTrigger className="group/prompt flex w-full items-center gap-2 text-left outline-none">
              <span className="text-muted-foreground">Turn {item.n} requested</span>
              <ChevronRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-data-[panel-open]/prompt:rotate-90" />
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-2">
              <Pre label="Prompt">{mark.prompt}</Pre>
            </CollapsibleContent>
          </Row>
        </Collapsible>
      );
    case "started":
      return (
        <Row icon={PlayIcon} at={item.at}>
          <span className="text-muted-foreground">
            Turn {item.n} started in sandbox <span className="font-mono text-xs">{mark.sandboxId}</span>
          </span>
        </Row>
      );
    case "resumed":
      return (
        <Row icon={RotateCcwIcon} tone="warning" at={item.at}>
          <span className="text-muted-foreground">Turn {item.n} resumed by run {mark.generation}</span>
        </Row>
      );
    case "ended": {
      const ok = mark.outcome === "done";
      const halted = mark.outcome === "cancelled" || mark.outcome === "interrupted";
      return (
        <Row icon={ok ? CheckCircle2Icon : halted ? SquareIcon : XCircleIcon} tone={ok ? "success" : halted ? "muted" : "destructive"} at={item.at}>
          <span>
            Turn {item.n} ended: {mark.text}
            {mark.costUsd !== null ? <span className="text-muted-foreground tabular-nums"> · {formatUsd(mark.costUsd)}</span> : null}
          </span>
        </Row>
      );
    }
  }
}

function AttemptDivider({ item }: { item: Of<"attempt"> }) {
  const ended = item.failure === "turn_failed" && item.outcome ? `${FAILURE_TEXT.turn_failed}: ${outcomeText(item.outcome, null)}` : FAILURE_TEXT[item.failure];
  return (
    <section aria-label={`Attempt ${item.n}`} className="flex flex-col gap-2 pt-6 pb-2">
      <div className="flex items-center gap-3">
        <span aria-hidden className="h-px flex-1 bg-border" />
        <h2 className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-foreground uppercase">
          <RotateCcwIcon aria-hidden className="size-3.5 text-muted-foreground" />
          Attempt {item.n}
        </h2>
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
      <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm">
        <p className="text-pretty text-muted-foreground">
          <Who actor={item.by} /> retried the job after attempt {item.n - 1} ended: {ended.toLowerCase()}.
          {item.pr ? (
            <>
              {" "}
              <a href={item.pr.url} target="_blank" rel="noreferrer" className="font-medium text-foreground underline-offset-4 hover:underline">
                PR #{item.pr.number}
              </a>{" "}
              {item.pr.closedBy === "factory" ? "was closed as superseded." : "was closed on GitHub."}
            </>
          ) : null}{" "}
          The new attempt starts from main on a fresh branch.
        </p>
        {item.note ? <blockquote className="border-l-2 border-foreground/20 pl-3 whitespace-pre-wrap break-words text-foreground">{item.note}</blockquote> : null}
      </div>
    </section>
  );
}

export function TimelineRow({ item, job }: { item: TimelineItem; job: string }) {
  switch (item.kind) {
    case "attempt":
      return <AttemptDivider item={item} />;
    case "queued":
      return (
        <Row icon={CircleDotIcon} at={item.at}>
          <span className="text-muted-foreground">Queued</span>
        </Row>
      );
    case "stage":
      return (
        <Row icon={ArrowRightIcon} tone={item.to === "failed" ? "destructive" : undefined} at={item.at}>
          <span className="flex flex-wrap items-center gap-2">
            <StageBadge stage={item.to} />
            <span className="text-xs text-muted-foreground">{CAUSE_TEXT[item.cause] ?? item.cause}</span>
          </span>
        </Row>
      );
    case "stage_refused":
      return (
        <Row icon={AlertTriangleIcon} tone="warning" at={item.at}>
          <span className="text-muted-foreground">
            A move to {item.to} was refused: {item.reason}
          </span>
        </Row>
      );
    case "turn":
      return <Turn item={item} />;
    case "message":
      return (
        <Row icon={item.role === "thought" ? BrainIcon : MessageSquareIcon} at={item.at}>
          <p className={cn("leading-relaxed whitespace-pre-wrap", item.role === "thought" && "text-muted-foreground italic")}>{item.text}</p>
          {item.clipped ? <p className="text-xs text-muted-foreground">The rest of this message is not shown.</p> : null}
        </Row>
      );
    case "tool":
      return <Tool item={item} />;
    case "plan":
      return (
        <Row icon={ListChecksIcon} at={item.at}>
          <ul className="flex flex-col gap-1">
            {item.entries.map((entry, i) => (
              <li key={i} className={cn("flex gap-2", entry.status === "completed" && "text-muted-foreground line-through")}>
                <span aria-hidden className="text-muted-foreground">
                  {entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "•" : "○"}
                </span>
                {entry.content}
              </li>
            ))}
          </ul>
        </Row>
      );
    case "report":
      return (
        <Row icon={FlagIcon} at={item.at}>
          <div className="flex flex-col gap-1.5 rounded-lg border bg-card px-3 py-2">
            <span className="flex items-center gap-2">
              <StageBadge stage={item.report.stage} />
              <span className="text-xs text-muted-foreground">stage report</span>
            </span>
            {item.report.summary ? <p className="leading-relaxed">{item.report.summary}</p> : null}
            {item.report.stage === "waiting" ? (
              <div className="flex flex-col gap-1">
                <p className="font-medium">{item.report.question.text}</p>
                <ul className="flex flex-wrap gap-1.5">
                  {item.report.question.options.map((option) => (
                    <li key={option}>
                      <Badge variant="secondary">{option}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </Row>
      );
    case "pr":
      return (
        <Collapsible>
          <Row icon={GitPullRequestIcon} at={item.at}>
            <CollapsibleTrigger className="group/pr flex w-full items-center gap-2 text-left outline-none">
              <span>
                <span className="text-muted-foreground">PR requested: </span>
                {item.request?.title}
              </span>
              <ChevronRightIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-data-[panel-open]/pr:rotate-90" />
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-2">{item.request?.body ? <Pre label="Body">{item.request.body}</Pre> : null}</CollapsibleContent>
          </Row>
        </Collapsible>
      );
    case "pr_opened":
      return (
        <Row icon={GitPullRequestIcon} tone="success" at={item.at}>
          <span>
            <span className="text-muted-foreground">PR opened: </span>
            <a href={item.url} target="_blank" rel="noreferrer" className="font-medium underline-offset-4 hover:underline">
              #{item.number}
            </a>
          </span>
        </Row>
      );
    case "pr_failed":
      return (
        <Row icon={XCircleIcon} tone="destructive" at={item.at}>
          <span className="text-destructive">
            {PR_FAILURE_TEXT[item.reason]}. {item.detail}
          </span>
          <span className="text-muted-foreground">{PR_FAILURE_HINTS[item.reason]}</span>
        </Row>
      );
    case "setup":
      return item.result.ok ? (
        <Row icon={WrenchIcon} at={item.at}>
          <span className="text-muted-foreground">Ran the repository&apos;s setup.</span>
        </Row>
      ) : (
        <Row icon={XCircleIcon} tone="destructive" at={item.at}>
          <span className="text-destructive">
            Setup failed: {item.result.step}
            {item.result.exitCode === null ? "" : ` (exit ${item.result.exitCode})`}.
          </span>
          {item.result.excerpt ? (
            <pre aria-label="Setup log" className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-words">
              {item.result.excerpt}
            </pre>
          ) : null}
        </Row>
      );
    case "checks": {
      const failed = item.error !== null || item.checks.some((c) => !c.passed);
      return (
        <Row icon={failed ? XCircleIcon : ListChecksIcon} tone={item.error ? "warning" : failed ? "destructive" : "success"} at={item.at}>
          <span className={item.error ? "text-warning" : failed ? "text-destructive" : undefined}>{checksTitle(item)}.</span>
          {item.error ? <span className="text-muted-foreground">{item.error}</span> : <CheckList checks={item.checks} />}
        </Row>
      );
    }
    case "answer":
      return (
        <Row icon={MessageSquareIcon} tone="success" at={item.at}>
          <span>
            <span className="text-muted-foreground">
              <Who actor={item.by} className="text-muted-foreground" /> answered:{" "}
            </span>
            <span className="whitespace-pre-wrap">{item.text}</span>
          </span>
        </Row>
      );
    case "control":
      return <Control item={item} job={job} />;
    case "driver":
      return <DriverChange item={item} />;
    case "notice":
      return (
        <Row icon={item.level === "error" ? XCircleIcon : item.level === "warn" ? AlertTriangleIcon : InfoIcon} tone={item.level === "error" ? "destructive" : item.level === "warn" ? "warning" : "muted"} at={item.at}>
          <span className={cn(item.level === "error" ? "text-destructive" : "text-muted-foreground")}>
            {item.actor ? (
              <>
                <Who actor={item.actor} className="text-muted-foreground" />{" "}
              </>
            ) : null}
            {item.text}
          </span>
        </Row>
      );
  }
}
