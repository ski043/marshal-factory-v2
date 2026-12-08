// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/threads/index.ts@21ce196
import { AttemptNumber, CommandId, GITHUB_LOGIN, JobId, RepoFullName, Source, TurnId } from "@factory/core";
import { z } from "zod";

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/** A source's id for one webhook delivery or event, such as GitHub's X-GitHub-Delivery. */
export const DeliveryId = z.string().regex(ID, "expected a delivery id").brand<"DeliveryId">();
export type DeliveryId = z.infer<typeof DeliveryId>;

/** What a stream is about. Its versions order its events, and fence who may write next. */
export type StreamKey =
  | { kind: "job"; job: JobId }
  | { kind: "attempt"; job: JobId; attempt: AttemptNumber }
  | { kind: "turn"; turn: TurnId }
  | { kind: "delivery"; source: Source; delivery: DeliveryId }
  | { kind: "command"; job: JobId; attempt: AttemptNumber; command: CommandId }
  | { kind: "member"; login: string }
  | { kind: "settings" }
  | { kind: "repo"; repo: RepoFullName };

export const jobStream = (job: JobId) => `job:${job}`;
export const attemptStream = (job: JobId, attempt: AttemptNumber) => `attempt:${job}#${attempt}`;
export const turnStream = (turn: TurnId) => `turn:${turn}`;
export const deliveryStream = (source: Source, delivery: DeliveryId) => `delivery:${source}:${delivery}`;
export const commandStream = (job: JobId, attempt: AttemptNumber, command: CommandId) => `command:${job}#${attempt}:${command}`;
export const memberStream = (login: string) => `member:${login}`;
export const SETTINGS_STREAM = "settings:workspace";
export const repoStream = (repo: RepoFullName) => `repo:${repo}`;

export class InvalidStream extends Error {
  override readonly name = "InvalidStream";
  constructor(readonly stream: string) {
    super(`${JSON.stringify(stream.slice(0, 200))} is not a job, attempt, turn, delivery, command, member, settings or repo stream`);
  }
}

export function parseStream(stream: string): StreamKey {
  const colon = stream.indexOf(":");
  const rest = stream.slice(colon + 1);
  switch (stream.slice(0, colon)) {
    case "job": {
      const job = JobId.safeParse(rest);
      if (job.success) return { kind: "job", job: job.data };
      break;
    }
    case "attempt": {
      const match = /^(.+)#([1-9]\d{0,5})$/.exec(rest);
      const job = JobId.safeParse(match?.[1]);
      if (match && job.success) return { kind: "attempt", job: job.data, attempt: AttemptNumber.parse(Number(match[2])) };
      break;
    }
    case "turn": {
      const turn = TurnId.safeParse(rest);
      if (turn.success) return { kind: "turn", turn: turn.data };
      break;
    }
    case "delivery": {
      const match = /^([a-z]+):(.+)$/.exec(rest);
      const source = Source.safeParse(match?.[1]);
      const delivery = DeliveryId.safeParse(match?.[2]);
      if (source.success && delivery.success) return { kind: "delivery", source: source.data, delivery: delivery.data };
      break;
    }
    case "command": {
      const match = /^(.+)#([1-9]\d{0,5}):([^:#]+)$/.exec(rest);
      const job = JobId.safeParse(match?.[1]);
      const command = CommandId.safeParse(match?.[3]);
      if (match && job.success && command.success) return { kind: "command", job: job.data, attempt: AttemptNumber.parse(Number(match[2])), command: command.data };
      break;
    }
    case "member":
      if (GITHUB_LOGIN.test(rest)) return { kind: "member", login: rest };
      break;
    case "settings":
      if (stream === SETTINGS_STREAM) return { kind: "settings" };
      break;
    case "repo": {
      const repo = RepoFullName.safeParse(rest);
      if (repo.success) return { kind: "repo", repo: repo.data };
      break;
    }
  }
  throw new InvalidStream(stream);
}

/** The job a stream's events group under, when its key names one. */
export const jobOfStream = (key: StreamKey): JobId | null => (key.kind === "job" || key.kind === "attempt" || key.kind === "command" ? key.job : null);
