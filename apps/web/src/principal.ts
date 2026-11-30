import { type Principal, principalOf } from "@factory/core";
import { auth } from "./auth";
import { requireOwner } from "./owner";

/** Who is acting. Only the owner can sign in until Phase 7, which replaces this body and no caller. */
export async function requirePrincipal(): Promise<Principal> {
  return principalOf(await requireOwner(), "owner");
}

/** For a route that answers JSON instead of redirecting: the signed-in principal, or null. */
export async function principalFrom(headers: Headers): Promise<Principal | null> {
  const check = await auth().enforceOwner(headers);
  return check.kind === "owner" ? principalOf(check.user, "owner") : null;
}
