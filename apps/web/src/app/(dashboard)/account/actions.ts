"use server";

import { ConnectedSource } from "@factory/core";
import { unlinkIdentity } from "@factory/db";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { linkDeps } from "../../../identity-links/deps";
import { startLink } from "../../../identity-links/link-flow";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";

export async function removePasskey(form: FormData): Promise<void> {
  await requirePrincipal();
  const id = form.get("id");
  if (typeof id !== "string" || !id) throw new Error("Removing a passkey needs its id.");
  await auth().api.deletePasskey({ headers: await headers(), body: { id } });
  revalidatePath("/account");
}

/** Sends the browser to the provider to prove the account. A POST, so neither a prefetch nor a stray link issues a state. */
export async function startLinking(form: FormData): Promise<void> {
  const me = await requirePrincipal();
  const provider = ConnectedSource.parse(form.get("provider"));
  const authorize = await startLink(await linkDeps(provider), { userId: me.id, sessionId: me.sessionId });
  redirect(authorize?.href ?? `/account?link=not_connected&provider=${provider}`);
}

export async function disconnectIdentity(form: FormData): Promise<void> {
  const me = await requirePrincipal();
  const provider = ConnectedSource.parse(form.get("provider"));
  await unlinkIdentity(db().db, me.id, provider);
  revalidatePath("/account");
}
