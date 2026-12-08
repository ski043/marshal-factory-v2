"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { INVITE_TOKEN } from "@factory/db";
import { returnPath } from "@/lib/return-path";
import { auth, inviteData } from "../../auth";

export async function signInWithGitHub(form: FormData): Promise<never> {
  const token = form.get("token");
  if (token !== null && !(typeof token === "string" && INVITE_TOKEN.test(token))) redirect("/sign-in/error?error=invite_invalid");
  const additionalData = typeof token === "string" ? inviteData(token) : undefined;
  const callbackURL = returnPath(form.get("next")) ?? "/";
  const { url } = await auth().api.signInSocial({ body: { provider: "github", callbackURL, ...(additionalData ? { additionalData } : {}) }, headers: await headers() });
  if (!url) throw new Error("Better Auth returned no GitHub authorization URL");
  redirect(url);
}
