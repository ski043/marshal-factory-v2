import { linearWebhookSecret } from "@factory/db";
import { after } from "next/server";
import { handleLinearWebhook } from "../../../../linear/webhook";
import { db, sealingKey, tasks } from "../../../../services";

const inbound = () => linearWebhookSecret(db().db, sealingKey());

export const POST = (request: Request) => handleLinearWebhook(request, { db: db().db, tasks, inbound, afterResponse: after });
