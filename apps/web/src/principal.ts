import { type Principal, principalOf } from "@factory/core";
import { auth } from "./auth";
import { requireOwner } from "./owner";

export async function requirePrincipal(): Promise<Principal> {
  return principalOf(await requireOwner(), "owner");
}

export async function principalFrom(headers: Headers): Promise<Principal | null> {
  const check = await auth().enforceOwner(headers);
  return check.kind === "owner" ? principalOf(check.user, "owner") : null;
}
