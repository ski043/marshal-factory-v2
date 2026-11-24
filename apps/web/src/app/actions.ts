"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "../auth";
import { requireOwner } from "../owner";

export async function signOut(): Promise<never> {
  await requireOwner();
  await auth().api.signOut({ headers: await headers() });
  redirect("/sign-in");
}
