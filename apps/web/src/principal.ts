import { type Principal, principalOf } from "@factory/core";
import { requireOwner } from "./owner";

/** Who is acting. Only the owner can sign in until Phase 7, which replaces this body and no caller. */
export async function requirePrincipal(): Promise<Principal> {
  return principalOf(await requireOwner(), "owner");
}
