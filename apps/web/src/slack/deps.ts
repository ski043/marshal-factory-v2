import { sourceInbound } from "@factory/db";
import { after } from "next/server";
import { authConfig } from "../auth";
import { db, sealingKey, tasks } from "../services";
import type { SlackDeps } from "./handler";

export function slackDeps(): SlackDeps {
  const database = db().db;
  return {
    db: database,
    tasks,
    signingSecret: async () => (await sourceInbound(database, sealingKey(), "slack"))?.signingSecret ?? null,
    baseUrl: authConfig(process.env).baseURL,
    afterResponse: after,
  };
}
