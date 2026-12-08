"use server";

import { connectSlackKey } from "@factory/core";
import { saveSourceConnection, sourceConfig, updateSourceConfig } from "@factory/db";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, sealingKey, tasks } from "../../../services";
import { forgetSigningSecret } from "../../../slack/signing-secret";

const SLACK_SETUP_PATH = "/setup/slack";

const Destination = z
  .object({ notify: z.enum(["owner_dm", "channel"]), channel: z.string().trim() })
  .transform(({ notify, channel }) => (notify === "owner_dm" ? ({ kind: "owner_dm" } as const) : { kind: "channel" as const, id: channel }))
  .refine((target) => target.kind === "owner_dm" || /^[CG][A-Z0-9]{2,20}$/.test(target.id), "bad_channel");

const Credentials = z.object({
  botToken: z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,}$/, "bad_token"),
  signingSecret: z.string().trim().regex(/^[0-9a-f]{32}$/, "bad_signing_secret"),
  clientId: z.string().trim().regex(/^\d+\.\d+$/, "bad_client_id"),
  clientSecret: z.string().trim().regex(/^[0-9a-f]{32}$/, "bad_client_secret"),
});

const field = (form: FormData, name: string) => String(form.get(name) ?? "");
const destinationOf = (form: FormData) => Destination.safeParse({ notify: field(form, "notify"), channel: field(form, "channel") });

export async function saveSlack(form: FormData): Promise<void> {
  const me = await requireCan("change_settings");
  const credentials = Credentials.safeParse({ botToken: field(form, "botToken"), signingSecret: field(form, "signingSecret"), clientId: field(form, "clientId"), clientSecret: field(form, "clientSecret") });
  const notify = destinationOf(form);
  if (!credentials.success) redirect(`${SLACK_SETUP_PATH}?result=${credentials.error.issues[0]?.message ?? "bad_token"}`);
  if (!notify.success) redirect(`${SLACK_SETUP_PATH}?result=bad_channel`);
  const database = db().db;
  const known = (await sourceConfig(database, "slack"))?.config;
  const { botToken, signingSecret, clientId, clientSecret } = credentials.data;
  const { updatedAt } = await saveSourceConnection(
    database,
    sealingKey(),
    "slack",
    {
      config: {
        teamId: known?.teamId ?? null,
        teamName: known?.teamName ?? null,
        botUserId: known?.botUserId ?? null,
        oauthClientId: clientId,
        notify: notify.data,
        notifyFrom: known?.notifyFrom ?? null,
        notifyProblem: null,
      },
      inbound: { signingSecret, oauthClientSecret: clientSecret },
      outbound: { botToken },
      state: "connecting",
    },
    me.actor,
  );
  forgetSigningSecret();
  let result = "connecting";
  try {
    await (await tasks()).start("connectSlack", [{ savedAt: updatedAt.toISOString() }], connectSlackKey(updatedAt));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "connectSlack did not start", error: String(error) }));
    result = "not_started";
  }
  redirect(`${SLACK_SETUP_PATH}?result=${result}`);
}

export async function changeSlackDestination(form: FormData): Promise<void> {
  await requireCan("change_settings");
  const notify = destinationOf(form);
  if (!notify.success) redirect(`${SLACK_SETUP_PATH}?result=bad_channel`);
  if (!(await sourceConfig(db().db, "slack"))) redirect(`${SLACK_SETUP_PATH}?result=not_saved`);
  await updateSourceConfig(db().db, "slack", { notify: notify.data, notifyProblem: null });
  redirect(`${SLACK_SETUP_PATH}?result=destination_saved`);
}
