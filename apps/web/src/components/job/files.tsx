"use client";

import type { FileView, Rev, TreeEntry, TreeView } from "@factory/driver/lens";
import { FileIcon, FileSymlinkIcon, SearchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { lensUrl, useLensRead, useRefresh } from "../../lens/client";
import { isLoading, LensSkeleton, NOT_IN_BASE, ProblemNotice, ReadAt, RefreshButton, onScreen, Untrusted } from "./lens-view";

const REV_TEXT: Record<Rev, string> = { work: "Work tree", base: "Base" };

const CHANGE_CLASS: Record<NonNullable<TreeEntry["changed"]>, string> = {
  added: "text-success",
  modified: "text-warning",
  deleted: "text-destructive",
};

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / 1_024 / 1_024).toFixed(1)} MiB`;
}

function RevSwitch({ rev, onChange, label }: { rev: Rev; onChange: (rev: Rev) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex h-7 items-center rounded-lg bg-muted p-[3px] text-xs">
      {(["work", "base"] as const).map((value) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={rev === value}
          onClick={() => onChange(value)}
          className={cn(
            "h-full rounded-md px-2 font-medium text-foreground/60 transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
            rev === value && "bg-background text-foreground shadow-sm dark:bg-input/30",
          )}
        >
          {REV_TEXT[value]}
        </button>
      ))}
    </div>
  );
}

function EntryRow({ entry, selected, onOpen }: { entry: TreeEntry; selected: boolean; onOpen: () => void }) {
  const slash = entry.path.lastIndexOf("/");
  const Icon = entry.kind === "link" ? FileSymlinkIcon : FileIcon;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={entry.changed ? `${entry.path}, ${entry.changed}` : entry.path}
        aria-current={selected || undefined}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
          selected && "bg-muted",
          entry.changed === "deleted" && "line-through decoration-muted-foreground/50",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">
          {slash >= 0 ? <span className="text-muted-foreground">{entry.path.slice(0, slash + 1)}</span> : null}
          {entry.path.slice(slash + 1)}
        </span>
        {entry.changed ? <span className={cn("shrink-0 font-sans text-[11px]", CHANGE_CLASS[entry.changed])}>{entry.changed}</span> : null}
      </button>
    </li>
  );
}

function FileText({ view }: { view: FileView }) {
  const lines = view.text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return (
    <div className="overflow-x-auto rounded-lg border bg-card font-mono text-xs leading-5">
      <div className="min-w-max py-1">
        {lines.map((line, i) => (
          <div key={i} className="flex">
            <span className="w-12 shrink-0 pr-3 text-right text-muted-foreground/60 select-none">{i + 1}</span>
            <span className="pr-4 whitespace-pre">{line}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

type Open = { path: string; rev: Rev };

function FilePane({ job, open, presses, onRev }: { job: string; open: Open; presses: number; onRev: (rev: Rev) => void }) {
  const read = useLensRead<FileView>(lensUrl(job, { kind: "file", ...open }), presses);
  const answer = onScreen(read);
  const loading = isLoading(read);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">{open.path}</span>
        {answer?.ok ? <span className="text-xs text-muted-foreground tabular-nums">{formatBytes(answer.value.size)}</span> : null}
        <RevSwitch rev={open.rev} onChange={onRev} label="File revision" />
      </div>
      {answer === null ? (
        <LensSkeleton rows={8} />
      ) : !answer.ok ? (
        <ProblemNotice
          refusal={answer.refusal}
          detail={answer.detail}
          {...(answer.refusal === "not_found" && open.rev === "base" ? { wording: NOT_IN_BASE } : {})}
          action={
            answer.refusal === "not_found" && open.rev === "work" ? (
              <Button variant="outline" size="sm" className="press" onClick={() => onRev("base")}>
                Open the base version
              </Button>
            ) : null
          }
        />
      ) : (
        <div className={cn("flex flex-col gap-2", loading && "opacity-60 transition-opacity")}>
          <FileText view={answer.value} />
          {answer.value.truncated ? <p className="text-xs text-muted-foreground">Showing the start of the file. The rest is past the read limit.</p> : null}
        </div>
      )}
    </div>
  );
}

function EntryList({ entries, open, onOpen }: { entries: readonly TreeEntry[]; open: Open | null; onOpen: (path: string) => void }) {
  const [filter, setFilter] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const changed = entries.filter((e) => e.changed !== null).length;
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return entries.filter((e) => (!changedOnly || e.changed !== null) && (needle === "" || e.path.toLowerCase().includes(needle)));
  }, [entries, filter, changedOnly]);
  return (
    <div className="flex w-full shrink-0 flex-col gap-2 md:w-64">
      <div className="flex items-center gap-2">
        <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background px-2 text-xs focus-within:ring-2 focus-within:ring-ring/50">
          <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files" aria-label="Filter files" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground" />
        </label>
        {changed > 0 ? (
          <Button variant={changedOnly ? "secondary" : "ghost"} size="sm" aria-pressed={changedOnly} onClick={() => setChangedOnly((v) => !v)}>
            Changed <span className="tabular-nums">{changed}</span>
          </Button>
        ) : null}
      </div>
      <ul aria-label="Files" className="flex max-h-[28rem] flex-col overflow-y-auto rounded-lg border bg-card p-1">
        {visible.length === 0 ? <li className="px-2 py-1.5 text-xs text-muted-foreground">No file matches.</li> : null}
        {visible.map((entry) => (
          <EntryRow key={entry.path} entry={entry} selected={open?.path === entry.path} onOpen={() => onOpen(entry.path)} />
        ))}
      </ul>
    </div>
  );
}

export function FilesTab({ job }: { job: string }) {
  const [presses, refresh] = useRefresh();
  const [rev, setRev] = useState<Rev>("work");
  const [open, setOpen] = useState<Open | null>(null);
  const read = useLensRead<TreeView>(lensUrl(job, { kind: "tree", rev }), presses);
  const answer = onScreen(read);
  const loading = isLoading(read);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <RevSwitch rev={rev} onChange={setRev} label="Tree revision" />
        {answer?.ok ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {answer.value.entries.length} {answer.value.entries.length === 1 ? "file" : "files"}
            {answer.value.truncated ? ", list cut at its limit" : ""}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-3">
          <ReadAt answer={answer} />
          {answer?.ok === false ? null : <RefreshButton loading={loading} onRefresh={refresh} />}
        </span>
      </div>
      {answer === null ? (
        <LensSkeleton />
      ) : !answer.ok ? (
        <ProblemNotice refusal={answer.refusal} detail={answer.detail} refresh={{ loading, onRefresh: refresh }} />
      ) : (
        <Untrusted className={cn(loading && "opacity-60 transition-opacity")}>
          <div className="flex flex-col gap-4 md:flex-row md:items-start">
            <EntryList entries={answer.value.entries} open={open} onOpen={(path) => setOpen({ path, rev })} />
            {open ? (
              <FilePane job={job} open={open} presses={presses} onRev={(next) => setOpen({ ...open, rev: next })} />
            ) : (
              <div className="flex min-h-40 flex-1 items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground">
                {answer.value.entries.length === 0 ? "The tree is empty." : "Choose a file to read it."}
              </div>
            )}
          </div>
        </Untrusted>
      )}
    </div>
  );
}
