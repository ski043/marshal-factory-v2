"use server";

import type { JobId } from "@factory/core";
import { type InviteResult, invitePath, inviteMember, kickJobs, removeMember } from "@factory/db";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { authConfig } from "../../../auth";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";

export type InviteState = { kind: "idle" } | { kind: "invited"; login: string; path: string; expiresAt: string } | { kind: "error"; message: string };

export type RemoveState = { kind: "idle" } | { kind: "removed" } | { kind: "error"; message: string };

const MEMBERS_PATH = "/members";

const SeatForm = z.strictObject({ login: z.string().max(100), requestId: z.uuid() });
const seatForm = (form: FormData) => SeatForm.safeParse({ login: String(form.get("login") ?? ""), requestId: form.get("requestId") });

const REFUSED: Record<Extract<InviteResult, { kind: "refused" }>["reason"], string> = {
  bad_login: "That is not a GitHub login. Use letters, digits and single hyphens, up to 39 characters.",
  is_owner: "That login is the owner's. The owner signs in as owner.",
  already_member: "That login is already a member.",
};

export async function invite(_previous: InviteState, form: FormData): Promise<InviteState> {
  const owner = await requireCan("manage_members");
  const input = seatForm(form);
  if (!input.success) return { kind: "error", message: "The invite form is incomplete." };
  const { ownerLogin } = authConfig(process.env);
  const result = await inviteMember(db().db, { login: input.data.login, by: owner.actor, requestId: input.data.requestId, ownerLogin, now: new Date() });
  revalidatePath(MEMBERS_PATH);
  switch (result.kind) {
    case "invited":
      return { kind: "invited", login: result.login, path: invitePath(result.token), expiresAt: result.expiresAt.toISOString() };
    case "repeated":
      return { kind: "error", message: "This invite was already sent. Press New link on its row for a link you can copy." };
    case "refused":
      return { kind: "error", message: REFUSED[result.reason] };
  }
}

// The removal already handed the jobs back and left their wake rows due, so a failed kick only delays the reactor.
async function kickBestEffort(jobs: JobId[], requestId: string): Promise<void> {
  try {
    await kickJobs(await tasks(), jobs, { cause: "intent", id: requestId });
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "could not kick the jobs a removal handed back", error: String(error) }));
  }
}

export async function remove(_previous: RemoveState, form: FormData): Promise<RemoveState> {
  const owner = await requireCan("manage_members");
  const input = seatForm(form);
  if (!input.success) return { kind: "error", message: "The remove form is incomplete." };
  const { requestId } = input.data;
  const result = await removeMember(db().db, { login: input.data.login, by: owner.actor, requestId, now: new Date() });
  revalidatePath(MEMBERS_PATH);
  if (result.kind === "refused") return { kind: "error", message: "That login has no seat." };
  await kickBestEffort(result.handedBack, requestId);
  return { kind: "removed" };
}
