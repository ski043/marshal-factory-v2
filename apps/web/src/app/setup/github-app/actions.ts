"use server";

import { SETUP_PATH } from "@factory/github";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "../../../owner";
import { tasks } from "../../../services";

export async function configureWebhook(form: FormData): Promise<void> {
  await requireOwner();
  const requestId = z.uuid().parse(form.get("requestId"));
  let result: string;
  try {
    const { runId } = await (await tasks()).start("configureWebhook", [], `configureWebhook:${requestId}`);
    result = `webhook_started&run=${encodeURIComponent(runId)}`;
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "configureWebhook did not start", error: String(error) }));
    result = "webhook_not_started";
  }
  redirect(`${SETUP_PATH}?result=${result}`);
}
