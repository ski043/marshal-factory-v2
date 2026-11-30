"use client";

import type { DiffFile, DiffView } from "@factory/driver/lens";
import { ChevronRightIcon, FileDiffIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { lensUrl, useLensRead, useRefresh } from "../../lens/client";
import { isLoading, LensSkeleton, type PrLink, ProblemNotice, ReadAt, RefreshButton, onScreen, Untrusted } from "./lens-view";

const STATUS: Record<DiffFile["status"], { letter: string; label: string; className: string }> = {
  added: { letter: "A", label: "added", className: "text-success" },
  modified: { letter: "M", label: "modified", className: "text-warning" },
  deleted: { letter: "D", label: "deleted", className: "text-destructive" },
};

const LINE: Record<"add" | "del" | "ctx", { sign: string; className: string }> = {
  add: { sign: "+", className: "bg-success/10" },
  del: { sign: "-", className: "bg-destructive/10" },
  ctx: { sign: " ", className: "" },
};

const NOTICE: Record<DiffFile["notices"][number]["reason"], string> = {
  type_changed: "Type changed",
  not_a_file: "Not a file",
  unreadable: "Unreadable",
  cut: "Cut",
};

const HUNK_START = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

type Numbered = { kind: "add" | "del" | "ctx"; text: string; old: number | null; new: number | null };

function numbered(header: string, lines: DiffFile["hunks"][number]["lines"]): Numbered[] {
  const start = HUNK_START.exec(header);
  let old = start ? Number(start[1]) : null;
  let next = start ? Number(start[2]) : null;
  return lines.map((line) => {
    const row: Numbered = { ...line, old: line.kind === "add" ? null : old, new: line.kind === "del" ? null : next };
    if (old !== null && line.kind !== "add") old++;
    if (next !== null && line.kind !== "del") next++;
    return row;
  });
}

function Hunk({ hunk }: { hunk: DiffFile["hunks"][number] }) {
  return (
    <div className="min-w-max">
      <div className="bg-muted/60 px-3 py-1 text-muted-foreground">{hunk.header}</div>
      {numbered(hunk.header, hunk.lines).map((line, i) => (
        <div key={i} className={cn("flex", LINE[line.kind].className)}>
          <span className="w-10 shrink-0 pr-2 text-right text-muted-foreground/60 select-none">{line.old ?? ""}</span>
          <span className="w-10 shrink-0 pr-2 text-right text-muted-foreground/60 select-none">{line.new ?? ""}</span>
          <span className={cn("w-4 shrink-0 select-none", line.kind === "add" && "text-success", line.kind === "del" && "text-destructive")}>{LINE[line.kind].sign}</span>
          <span className="pr-4 whitespace-pre">{line.text}</span>
        </div>
      ))}
    </div>
  );
}

function FileCard({ file }: { file: DiffFile }) {
  const status = STATUS[file.status];
  const silent = file.hunks.length === 0 && file.notices.length === 0;
  return (
    <Collapsible defaultOpen className="overflow-hidden rounded-lg border bg-card">
      <CollapsibleTrigger className="group/file flex w-full items-center gap-2 px-3 py-2 text-left text-xs outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50">
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-data-[panel-open]/file:rotate-90" />
        <span className={cn("w-3 shrink-0 font-mono font-semibold", status.className)} title={status.label}>
          {status.letter}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
        {file.binary ? <Badge variant="outline">binary</Badge> : null}
        {[...new Set(file.notices.map((notice) => notice.reason))].map((reason) => (
          <Badge key={reason} variant="outline">
            {NOTICE[reason].toLowerCase()}
          </Badge>
        ))}
        <span className="shrink-0 font-mono tabular-nums">
          <span className="text-success">+{file.additions}</span> <span className="text-destructive">-{file.deletions}</span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="overflow-x-auto border-t font-mono text-xs leading-5">
          {file.notices.map((notice, i) => (
            <p key={i} className="border-b px-3 py-2 font-sans text-muted-foreground last:border-b-0">
              <span className="font-medium text-foreground">{NOTICE[notice.reason]}:</span> {notice.detail}
            </p>
          ))}
          {file.hunks.map((hunk, i) => (
            <Hunk key={i} hunk={hunk} />
          ))}
          {silent ? <p className="px-3 py-2 font-sans text-muted-foreground">{file.binary ? "Binary file, not shown." : "No text changes to show."}</p> : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Summary({ view }: { view: DiffView }) {
  const additions = view.files.reduce((n, f) => n + f.additions, 0);
  const deletions = view.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">
        {view.files.length + view.omitted} {view.files.length + view.omitted === 1 ? "file" : "files"} changed
      </span>
      <span className="font-mono tabular-nums">
        <span className="text-success">+{additions}</span> <span className="text-destructive">-{deletions}</span>
      </span>
      <span>
        against base <span className="font-mono">{view.base.slice(0, 7)}</span>
      </span>
    </span>
  );
}

export function DiffTab({ job, pr }: { job: string; pr: PrLink | null }) {
  const [presses, refresh] = useRefresh();
  const read = useLensRead<DiffView>(lensUrl(job, { kind: "diff" }), presses);
  const answer = onScreen(read);
  const loading = isLoading(read);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {answer?.ok ? <Summary view={answer.value} /> : <span className="text-xs text-muted-foreground">The work tree against the attempt&apos;s base</span>}
        <span className="ml-auto flex items-center gap-3">
          <ReadAt answer={answer} />
          {answer?.ok === false ? null : <RefreshButton loading={loading} onRefresh={refresh} />}
        </span>
      </div>
      {answer === null ? (
        <LensSkeleton />
      ) : !answer.ok ? (
        <ProblemNotice refusal={answer.refusal} detail={answer.detail} pr={pr} refresh={{ loading, onRefresh: refresh }} />
      ) : answer.value.files.length === 0 && answer.value.omitted === 0 ? (
        <div role="status" className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center">
          <FileDiffIcon aria-hidden className="size-4 text-muted-foreground" />
          <p className="text-sm font-medium">No changes against the base</p>
          <p className="text-xs text-muted-foreground">The agent has not changed a file yet, or has undone its changes.</p>
        </div>
      ) : (
        <Untrusted className={cn(loading && "opacity-60 transition-opacity")}>
          {answer.value.files.map((file) => (
            <FileCard key={file.path} file={file} />
          ))}
          {answer.value.omitted > 0 || answer.value.truncated ? (
            <p className="text-xs text-muted-foreground">
              {answer.value.omitted > 0 ? `${answer.value.omitted} more ${answer.value.omitted === 1 ? "file is" : "files are"} not shown. ` : ""}
              {answer.value.truncated ? "The diff was cut at its size limit." : ""}
            </p>
          ) : null}
        </Untrusted>
      )}
    </div>
  );
}
