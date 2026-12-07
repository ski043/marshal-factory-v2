"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { INVITE_TOKEN } from "@factory/db";
import { auth, inviteData } from "../../auth";

async function startGitHubSignIn(additionalData?: Record<string, string>): Promise<never> {
  const { url } = await auth().api.signInSocial({ body: { provider: "github", callbackURL: "/", ...(additionalData ? { additionalData } : {}) }, headers: await headers() });
  if (!url) throw new Error("Better Auth returned no GitHub authorization URL");
  redirect(url);
}

export async function signInWithGitHub(): Promise<never> {
  return startGitHubSignIn();
}

/** Starts GitHub sign-in carrying the invite token, which the callback checks against the seat. */
export async function signInWithInvite(form: FormData): Promise<never> {
  const token = form.get("token");
  if (typeof token !== "string" || !INVITE_TOKEN.test(token)) redirect("/sign-in/error?error=invite_invalid");
  return startGitHubSignIn(inviteData(token));
}
