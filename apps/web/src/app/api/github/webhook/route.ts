import { webhookSecret } from "@factory/db";
import { after } from "next/server";
import { handleGitHubWebhook } from "../../../../github/webhook";
import { db, sealingKey, tasks } from "../../../../services";

export const POST = (request: Request) => handleGitHubWebhook(request, { db: db().db, tasks, secret: () => webhookSecret(db().db, sealingKey()), afterResponse: after });
