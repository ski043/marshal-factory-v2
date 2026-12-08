import type { TaskStarter } from "@factory/core";
import type { Db } from "@factory/db";
import type { SlackRequest } from "@factory/sources";

export type SlackRoute = "commands" | "interactions";

export interface SlackDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  signingSecret: () => Promise<string | null>;
  baseUrl: string;
  afterResponse: (work: () => Promise<void>) => void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: () => Date;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export type Acting = Exclude<SlackRequest, { kind: "ignore" }>;

export const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "info", component: "slack", msg, ...fields }));
