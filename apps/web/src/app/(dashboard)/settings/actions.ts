"use server";

import { WorkspaceSettings } from "@factory/core";
import { changeSettings, jobsWaitingForSlot, kickJobs } from "@factory/db";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";

export type SettingsState = { kind: "idle" } | { kind: "saved" } | { kind: "unchanged" } | { kind: "error"; message: string };

const RequestId = z.uuid();

const settingsOf = (form: FormData) =>
  WorkspaceSettings.safeParse({ defaultHarness: form.get("defaultHarness"), defaultModel: form.get("defaultModel") || null, maxRunning: Number(form.get("maxRunning")) });

// The save already stands; a lost kick only leaves a waiting job for the reconcile cron.
async function kickWaiting(maxRunning: number, requestId: string): Promise<void> {
  try {
    await kickJobs(await tasks(), await jobsWaitingForSlot(db().db, maxRunning), { cause: "intent", id: requestId });
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not kick the jobs waiting for a slot", error: String(error) }));
  }
}

export async function saveSettings(_previous: SettingsState, form: FormData): Promise<SettingsState> {
  const owner = await requireCan("change_settings");
  const requestId = RequestId.safeParse(form.get("requestId"));
  if (!requestId.success) return { kind: "error", message: "The settings form is incomplete. Reload the page." };
  const next = settingsOf(form);
  if (!next.success) return { kind: "error", message: next.error.issues[0]?.message ?? "Those settings are not valid." };
  const result = await changeSettings(db().db, { next: next.data, by: owner.actor, requestId: requestId.data });
  if (result === "unchanged") return { kind: "unchanged" };
  revalidatePath("/settings");
  revalidatePath("/");
  await kickWaiting(next.data.maxRunning, requestId.data);
  return { kind: "saved" };
}
