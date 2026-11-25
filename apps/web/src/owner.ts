import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth, deniedPath } from "./auth";

export async function requireOwner() {
  const check = await auth().enforceOwner(await headers());
  if (check.kind !== "owner") redirect(deniedPath(check));
  return { ...check.user, sessionId: check.sessionId };
}
