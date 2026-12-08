"use client";

import type { ActivitySubject } from "@factory/db";
import type { Activity, ActivityAction } from "@factory/events";
import {
  CircleStopIcon,
  EyeOffIcon,
  FilePlusIcon,
  FolderPlusIcon,
  GitMergeIcon,
  HandIcon,
  KeyRoundIcon,
  type LucideIcon,
  MessageCircleReplyIcon,
  MessageSquareIcon,
  PauseIcon,
  PowerIcon,
  PowerOffIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  UserCheckIcon,
  UserMinusIcon,
  UserPlusIcon,
  UserXIcon,
  Undo2Icon,
} from "lucide-react";
import Link from "next/link";
import { LocalTime } from "@/components/local-time";
import { jobPath } from "@factory/core";
import { Who } from "./actor-names";

const ACTION: Record<ActivityAction, { verb: string; icon: LucideIcon }> = {
  filed: { verb: "filed", icon: FilePlusIcon },
  answered: { verb: "answered", icon: MessageCircleReplyIcon },
  steered: { verb: "sent a message to", icon: MessageSquareIcon },
  interrupted: { verb: "interrupted", icon: PauseIcon },
  stopped: { verb: "stopped", icon: CircleStopIcon },
  took_over: { verb: "took over", icon: HandIcon },
  handed_back: { verb: "handed back", icon: Undo2Icon },
  forced_hand_back: { verb: "forced a hand back of", icon: Undo2Icon },
  approved_merge: { verb: "pressed Merge on", icon: GitMergeIcon },
  retried_job: { verb: "retried", icon: RotateCcwIcon },
  retried_pr: { verb: "retried the PR of", icon: RotateCcwIcon },
  retried_revert: { verb: "retried the revert of", icon: RotateCcwIcon },
  dismissed: { verb: "dismissed an inbox item of", icon: EyeOffIcon },
  ran_command: { verb: "ran a command in", icon: TerminalIcon },
  invited: { verb: "invited", icon: UserPlusIcon },
  revoked_invite: { verb: "revoked the invite of", icon: UserXIcon },
  joined: { verb: "joined the team", icon: UserCheckIcon },
  removed: { verb: "removed", icon: UserMinusIcon },
  changed_settings: { verb: "changed the", icon: SlidersHorizontalIcon },
  changed_repo_policy: { verb: "changed the policy of", icon: SlidersHorizontalIcon },
  added_repo: { verb: "added", icon: FolderPlusIcon },
  enabled_repo: { verb: "enabled", icon: PowerIcon },
  disabled_repo: { verb: "disabled", icon: PowerOffIcon },
  saved_secret: { verb: "saved a secret of", icon: KeyRoundIcon },
  removed_secret: { verb: "removed a secret of", icon: KeyRoundIcon },
};

/** A job page's own activity has no subject: every row is about that job. */
export type ActivityEntry = Activity & { subject?: ActivitySubject };

function Subject({ entry }: { entry: ActivityEntry }) {
  const { subject } = entry;
  if (subject === undefined) return "this job";
  if (subject.kind === "member") return entry.action === "joined" ? null : <span className="font-medium text-foreground">{subject.login}</span>;
  if (subject.kind === "settings") return <span className="font-medium text-foreground">settings</span>;
  if (subject.kind === "repo") return <span className="font-mono font-medium text-foreground">{subject.repo}</span>;
  return (
    <Link href={jobPath(subject.job)} className="font-medium text-foreground underline-offset-4 hover:underline">
      {subject.title ?? subject.job}
    </Link>
  );
}

function Row({ entry }: { entry: ActivityEntry }) {
  const { verb, icon: Icon } = ACTION[entry.action];
  const subject = <Subject entry={entry} />;
  const detail = entry.action === "filed" && entry.subject !== undefined ? "" : entry.detail;
  return (
    <li className="flex gap-3 py-2.5" data-key={entry.key}>
      <span aria-hidden className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="size-3.5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-sm text-muted-foreground">
          <Who actor={entry.actor} /> {verb} {subject}
          {entry.attempt !== null && entry.attempt > 1 ? <span> (attempt {entry.attempt})</span> : null}
        </p>
        {detail ? <p className="line-clamp-2 text-xs break-words whitespace-pre-wrap text-muted-foreground">{detail}</p> : null}
      </div>
      <LocalTime iso={entry.at} className="shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums" />
    </li>
  );
}

export function ActivityList({ entries, label }: { entries: readonly ActivityEntry[]; label: string }) {
  return (
    <ol aria-label={label} className="flex flex-col divide-y">
      {entries.map((entry) => (
        <Row key={entry.key} entry={entry} />
      ))}
    </ol>
  );
}
