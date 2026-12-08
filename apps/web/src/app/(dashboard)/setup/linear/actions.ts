"use server";

import { connectLinearKey, RepoFullName } from "@factory/core";
import { isEnabledRepo, saveSourceConnection, sourceConfig, sourceInbound, updateSourceConfig } from "@factory/db";
import { revalidatePath } from "next/cache";
import { requireCan } from "../../../../principal";
import { db, sealingKey, tasks } from "../../../../services";

export type LinearFormState = { kind: "idle" } | { kind: "checking" } | { kind: "saved" } | { kind: "error"; message: string };

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

/** Saves what the owner pasted and starts the check that connects it. With no new API key it changes only the settings that need no check. */
export async function saveLinear(_previous: LinearFormState, form: FormData): Promise<LinearFormState> {
  const owner = await requireCan("change_settings");
  const apiKey = field(form, "apiKey");
  const oauthClientId = field(form, "oauthClientId") || null;
  const oauthClientSecret = field(form, "oauthClientSecret") || null;
  const repo = field(form, "defaultRepo");
  const defaultRepo = repo ? RepoFullName.safeParse(repo) : null;
  if (defaultRepo && (!defaultRepo.success || !(await isEnabledRepo(db().db, defaultRepo.data)))) return { kind: "error", message: "Pick an enabled repository as the default." };
  const current = await sourceConfig(db().db, "linear");
  const sameClient = oauthClientId === (current?.config.oauthClientId ?? null);
  if (!apiKey) {
    if (!current) return { kind: "error", message: "Paste a Linear API key." };
    if (!sameClient || oauthClientSecret) return { kind: "error", message: "Paste the API key again to change the OAuth client." };
    await updateSourceConfig(db().db, "linear", { defaultRepo: defaultRepo?.data ?? null });
    revalidatePath("/setup/linear");
    return { kind: "saved" };
  }
  const inbound = current ? await sourceInbound(db().db, sealingKey(), "linear") : null;
  const clientSecret = oauthClientId ? (oauthClientSecret ?? (sameClient ? (inbound?.oauthClientSecret ?? null) : null)) : null;
  if (oauthClientId && !clientSecret) return { kind: "error", message: "Paste the OAuth client secret that goes with the client id." };
  const { updatedAt } = await saveSourceConnection(
    db().db,
    sealingKey(),
    "linear",
    {
      config: { organizationId: current?.config.organizationId ?? null, organizationName: current?.config.organizationName ?? null, urlKey: current?.config.urlKey ?? null, webhookId: current?.config.webhookId ?? null, defaultRepo: defaultRepo?.data ?? null, oauthClientId },
      inbound: { webhookSecret: inbound?.webhookSecret ?? null, oauthClientSecret: clientSecret },
      outbound: { apiKey },
      state: "connecting",
    },
    owner.actor,
  );
  revalidatePath("/setup/linear");
  try {
    await (await tasks()).start("connectLinear", [{ savedAt: updatedAt.toISOString() }], connectLinearKey(updatedAt));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "connectLinear did not start", error: String(error) }));
    return { kind: "error", message: "Saved, but the check could not reach Render. Save again in a minute." };
  }
  return { kind: "checking" };
}
