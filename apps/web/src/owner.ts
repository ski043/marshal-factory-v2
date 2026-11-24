import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth, deniedPath } from "./auth";

/** The one way a page or server action learns who is signed in. Anyone but the current owner is signed out and redirected. */
export async function requireOwner() {
  const check = await auth().checkOwner(await headers());
  if (check.kind !== "owner") redirect(deniedPath(check));
  return check.user;
}
