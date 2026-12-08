import { sourceConfig, sourceInbound } from "@factory/db";
import { after } from "next/server";
import { handleLinearWebhook } from "../../../../linear/webhook";
import { db, sealingKey, tasks } from "../../../../services";

async function inbound() {
  const [info, secrets] = await Promise.all([sourceConfig(db().db, "linear"), sourceInbound(db().db, sealingKey(), "linear")]);
  return secrets ? { webhookSecret: secrets.webhookSecret, organizationId: info?.config.organizationId ?? null } : null;
}

export const POST = (request: Request) => handleLinearWebhook(request, { db: db().db, tasks, inbound, afterResponse: after });
