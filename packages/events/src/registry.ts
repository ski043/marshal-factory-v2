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
  attemptStarted,
  controlDelivered,
  controlRequested,
  controlSettled,
  deliveryRecorded,
  jobClaimed,
  jobStageChanged,
  jobStageRefused,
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
  attemptStarted,
  deliveryRecorded,
  turnRequested,
  turnDispatched,
  sandboxReserved,
  sandboxAttached,
  workspacePrepared,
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
] as const;

export const EVENT_SPECS = [...TURN_SPECS, ...FACTORY_SPECS] as const;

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
