import { type Action, can, type Principal } from "@factory/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { auth, deniedPath } from "./auth";

export type SignedIn = Principal & { sessionId: string };

/** One admission per request: a layout, its page and their server actions share it instead of each re-running the rule. */
const admitRequest = cache(async () => auth().admit(await headers()));

export async function requirePrincipal(): Promise<SignedIn> {
  const admission = await admitRequest();
  if (admission.kind !== "admitted") redirect(deniedPath(admission));
  return { ...admission.principal, sessionId: admission.sessionId };
}

export async function requireCan(action: Action): Promise<SignedIn> {
  const me = await requirePrincipal();
  if (!can(me.role, action)) notFound();
  return me;
}

export async function principalFrom(headers: Headers): Promise<Principal | null> {
  const admission = await auth().admit(headers);
  return admission.kind === "admitted" ? admission.principal : null;
}
