import type { z } from "zod";
import {
  agentMessage,
  agentPlan,
  agentUsage,
  controlReceived,
  driverFinished,
  driverNotice,
  lineRejected,
  permissionDecided,
  prRequested,
  promptSent,
  sessionReady,
  stageReported,
  toolFinished,
  toolStarted,
} from "./agent";
import type { EventSpec } from "./define";
import {
  answerRecorded,
  attemptRetryRefused,
  attemptRetryRequested,
  attemptStarted,
  attentionDismissed,
  commandEnded,
  commandOutput,
  memberInvited,
  memberJoined,
  memberRemoved,
  settingsChanged,
  repoPolicyChanged,
  repoAdded,
  repoEnabledChanged,
  repoSecretSaved,
  repoSecretRemoved,
  commandRequested,
  commandStarted,
  checksFinished,
  checksStarted,
  driverChanged,
  controlDelivered,
  controlRequested,
  controlSettled,
  deliveryRecorded,
  jobClaimed,
  jobStageChanged,
  jobStageRefused,
  jobArchived,
  effectFailed,
  effectFinished,
  effectStarted,
  mergeApproved,
  revertRetryRequested,
  watchEnded,
  mergeDecided,
  mergeRecorded,
  prDispatched,
  prFailed,
  prObserved,
  prOpened,
  prPushing,
  prRetryRequested,
  sandboxAttached,
  sandboxReleased,
  sandboxReserved,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
  workspacePrepared,
  workspaceSetUp,
  baseRefreshed,
} from "./factory";

export const LINE_SPECS = [
  sessionReady,
  promptSent,
  agentMessage,
  agentPlan,
  toolStarted,
  toolFinished,
  permissionDecided,
  stageReported,
  prRequested,
  agentUsage,
  controlReceived,
  driverNotice,
  driverFinished,
] as const;

export const TURN_SPECS = [...LINE_SPECS, lineRejected] as const;

export const FACTORY_SPECS = [
  jobClaimed,
  jobStageChanged,
  jobStageRefused,
  jobArchived,
  attemptStarted,
  deliveryRecorded,
  turnRequested,
  turnDispatched,
  sandboxReserved,
  sandboxAttached,
  workspacePrepared,
  workspaceSetUp,
  baseRefreshed,
  turnStarted,
  turnEnded,
  prDispatched,
  prPushing,
  prOpened,
  prFailed,
  prRetryRequested,
  answerRecorded,
  sandboxReleased,
  controlRequested,
  controlDelivered,
  controlSettled,
  prObserved,
  mergeRecorded,
  mergeDecided,
  mergeApproved,
  effectStarted,
  effectFinished,
  effectFailed,
  watchEnded,
  revertRetryRequested,
  attemptRetryRequested,
  attemptRetryRefused,
  driverChanged,
  attentionDismissed,
  commandRequested,
  commandStarted,
  commandEnded,
  commandOutput,
  checksStarted,
  checksFinished,
  memberInvited,
  memberJoined,
  memberRemoved,
  settingsChanged,
  repoPolicyChanged,
  repoAdded,
  repoEnabledChanged,
  repoSecretSaved,
  repoSecretRemoved,
] as const;

export const EVENT_SPECS = [...TURN_SPECS, ...FACTORY_SPECS] as const;

export type JobStreamType = Extract<(typeof FACTORY_SPECS)[number], { stream: "job" }>["type"];

export const ATTEMPT_SCOPE: Readonly<Record<JobStreamType, "payload" | "by_id" | "job">> = {
  "job.claimed": "job",
  "job.stage_changed": "job",
  "job.stage_refused": "job",
  "job.archived": "job",
  "pr_retry.requested": "by_id",
  "answer.recorded": "by_id",
  "sandbox.released": "payload",
  "control.requested": "payload",
  "control.delivered": "by_id",
  "control.settled": "by_id",
  "pr.observed": "payload",
  "merge.recorded": "payload",
  "merge.decided": "payload",
  "merge.approved": "payload",
  "effect.started": "payload",
  "effect.finished": "by_id",
  "effect.failed": "by_id",
  "watch.ended": "by_id",
  "revert.retry_requested": "by_id",
  "attempt.retry_requested": "payload",
  "attempt.retry_refused": "payload",
  "driver.changed": "payload",
  "attention.dismissed": "payload",
};

type Of<S> = S extends EventSpec<infer T, infer P> ? { type: T; payload: z.output<P> } : never;
export type AgentEvent = Of<(typeof LINE_SPECS)[number]>;
export type TurnEvent = Of<(typeof TURN_SPECS)[number]>;
export type FactoryEvent = Of<(typeof FACTORY_SPECS)[number]>;
export type StoredEvent = TurnEvent | FactoryEvent;

const byType = (specs: readonly EventSpec[]) => new Map<string, EventSpec>(specs.map((spec) => [spec.type, spec]));
const EVENTS = byType(EVENT_SPECS);
const LINES = byType(LINE_SPECS);

export function specFor(type: string): (typeof EVENT_SPECS)[number] | undefined {
  return EVENTS.get(type) as (typeof EVENT_SPECS)[number] | undefined;
}

export function lineSpecFor(type: string): (typeof LINE_SPECS)[number] | undefined {
  return LINES.get(type) as (typeof LINE_SPECS)[number] | undefined;
}
