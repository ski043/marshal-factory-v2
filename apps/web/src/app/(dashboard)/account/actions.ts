"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { auth } from "../../../auth";
import { requirePrincipal } from "../../../principal";

export async function removePasskey(form: FormData): Promise<void> {
  await requirePrincipal();
  const id = form.get("id");
  if (typeof id !== "string" || !id) throw new Error("Removing a passkey needs its id.");
  await auth().api.deletePasskey({ headers: await headers(), body: { id } });
  revalidatePath("/account");
}
