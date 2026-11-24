"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "../auth";

export async function signInWithGitHub(): Promise<never> {
  const { url } = await auth().api.signInSocial({ body: { provider: "github", callbackURL: "/" }, headers: await headers() });
  if (!url) throw new Error("Better Auth returned no GitHub authorization URL");
  redirect(url);
}

export async function signOut(): Promise<never> {
  await auth().api.signOut({ headers: await headers() });
  redirect("/sign-in");
}
