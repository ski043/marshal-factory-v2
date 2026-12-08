import { CHECK_NAME_LABELS, type EvidenceCheck, formatDuration, shortSha } from "@factory/core";
import { CircleCheckIcon, CircleXIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import type { ChecksView } from "../../live/timeline";

/** One line per check, and the scrubbed end of a failing check's output under it. */
export function CheckList({ checks }: { checks: readonly EvidenceCheck[] }) {
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Checks">
      {checks.map((check, i) => (
        <li key={`${check.name}-${i}`} data-check={check.name} data-passed={check.passed} className="flex flex-col gap-1">
          <span className={`flex items-center gap-1.5 ${check.passed ? "" : "text-destructive"}`}>
            {check.passed ? <CircleCheckIcon aria-hidden className="size-3.5 shrink-0 text-success" /> : <CircleXIcon aria-hidden className="size-3.5 shrink-0" />}
            <span className="font-medium">{CHECK_NAME_LABELS[check.name]}</span>
            <span className="text-xs text-muted-foreground">
              {check.passed ? "passed" : check.exitCode === null ? "was stopped" : `exited ${check.exitCode}`} · {formatDuration(check.durationMs)}
            </span>
          </span>
          {!check.passed && check.outputTail ? (
            <pre aria-label={`${CHECK_NAME_LABELS[check.name]} output`} className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-words">
              {check.outputTail}
            </pre>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function checksTitle(checks: Pick<ChecksView, "sha" | "checks" | "error">): string {
  const at = shortSha(checks.sha);
  if (checks.error) return `The checks did not run at ${at}`;
  const passed = checks.checks.filter((c) => c.passed).length;
  return passed === checks.checks.length ? `Checks passed at ${at}` : `Checks failed at ${at}: ${passed}/${checks.checks.length} passed`;
}

/** The latest checks of the attempt's PR head. They do not gate the merge. */
export function ChecksPanel({ checks }: { checks: ChecksView | null }) {
  if (!checks) return null;
  return (
    <section aria-label="Recipe checks" className="flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-sm">
      {checks.running ? (
        <p className="flex items-center gap-1.5 font-medium">
          <Spinner className="size-3.5" />
          Running the recipe&apos;s checks at <span className="font-mono text-xs font-normal text-muted-foreground">{shortSha(checks.sha)}</span>
        </p>
      ) : (
        <>
          <p className="font-medium">{checksTitle(checks)}</p>
          {checks.error ? <p className="text-pretty text-warning">{checks.error}</p> : <CheckList checks={checks.checks} />}
        </>
      )}
      <p className="text-xs text-muted-foreground">The factory runs these in a sandbox of their own. They do not block or allow a merge.</p>
    </section>
  );
}
