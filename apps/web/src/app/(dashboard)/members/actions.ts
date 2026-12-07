"use server";

import { type InviteResult, invitePath, inviteMember, removeMember, submitIntent } from "@factory/db";
import { revalidatePath } from "next/cache";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authConfig } from "../../../auth";
import { requireCan } from "../../../principal";
import { db, tasks } from "../../../services";

export type InviteState = { kind: "idle" } | { kind: "invited"; login: string; path: string; expiresAt: string } | { kind: "error"; message: string };

export type RemoveState = { kind: "idle" } | { kind: "removed"; handedBack: number; failed: number } | { kind: "error"; message: string };

const MEMBERS_PATH = "/members";

const InviteForm = z.strictObject({ login: z.string().max(100), requestId: z.uuid() });

const REFUSED: Record<Extract<InviteResult, { kind: "refused" }>["reason"], string> = {
  bad_login: "That is not a GitHub login. Use letters, digits and single hyphens, up to 39 characters.",
  is_owner: "That login is the owner's. The owner signs in as owner.",
  already_member: "That login is already a member.",
};

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "warn", component: "web", msg, ...fields }));

/** Invites a login, or gives an open or removed seat a new link. The link is in the result only: it is never stored. */
export async function invite(_previous: InviteState, form: FormData): Promise<InviteState> {
  const owner = await requireCan("manage_members");
  const input = InviteForm.safeParse({ login: String(form.get("login") ?? ""), requestId: form.get("requestId") });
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

const RemoveForm = z.strictObject({ login: z.string().max(100), requestId: z.uuid() });

/** Revokes an invite or removes a member, then hands back, as the owner, every job the member still drives. */
export async function remove(_previous: RemoveState, form: FormData): Promise<RemoveState> {
  const owner = await requireCan("manage_members");
  const input = RemoveForm.safeParse({ login: String(form.get("login") ?? ""), requestId: form.get("requestId") });
  if (!input.success) return { kind: "error", message: "The remove form is incomplete." };
  const result = await removeMember(db().db, { login: input.data.login, by: owner.actor, requestId: input.data.requestId });
  revalidatePath(MEMBERS_PATH);
  if (result.kind === "refused") return { kind: "error", message: "That login has no seat." };
  let failed = 0;
  for (const job of result.drives) {
    const handed = await submitIntent(db().db, tasks, owner, job, { kind: "hand_back", note: null, requestId: randomUUID() }).catch((error: unknown) => ({ ok: false, error: String(error) }) as const);
    if (!handed.ok) {
      failed++;
      log("hand back after removal failed", { job, login: result.login, result: handed });
    }
  }
  return { kind: "removed", handedBack: result.drives.length - failed, failed };
}
