"use server";

import { ConnectedSource } from "@factory/core";
import { unlinkIdentity } from "@factory/db";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { auth } from "../../../auth";
import { requirePrincipal } from "../../../principal";
import { db } from "../../../services";

export async function removePasskey(form: FormData): Promise<void> {
  await requirePrincipal();
  const id = form.get("id");
  if (typeof id !== "string" || !id) throw new Error("Removing a passkey needs its id.");
  await auth().api.deletePasskey({ headers: await headers(), body: { id } });
  revalidatePath("/account");
}

export async function disconnectIdentity(form: FormData): Promise<void> {
  const me = await requirePrincipal();
  const provider = ConnectedSource.parse(form.get("provider"));
  await unlinkIdentity(db().db, me.id, provider);
  revalidatePath("/account");
}
