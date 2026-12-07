"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "../auth";
import { requirePrincipal } from "../principal";

export async function signOut(): Promise<never> {
  await requirePrincipal();
  await auth().api.signOut({ headers: await headers() });
  redirect("/sign-in");
}
