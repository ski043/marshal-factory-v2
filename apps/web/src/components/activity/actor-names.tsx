"use client";

import { parseActor } from "@factory/core";
import { createContext, type ReactNode, use } from "react";

const ActorNames = createContext<Readonly<Record<string, string>>>({});

/** Names from resolveActors, merged over the ones an outer provider already gave. */
export function ActorNamesProvider({ names, children }: { names: Readonly<Record<string, string>>; children: ReactNode }) {
  const outer = use(ActorNames);
  return <ActorNames value={{ ...outer, ...names }}>{children}</ActorNames>;
}

/** A user id nobody resolved yet reads as "someone" until the page reloads; a legacy login is its own name. */
export function useActorName(actor: string): string {
  const names = use(ActorNames);
  const name = names[actor];
  if (name) return name;
  const ref = parseActor(actor);
  return ref.kind === "legacy" ? ref.login : ref.kind === "factory" ? "The factory" : "Someone";
}

export function Who({ actor, className }: { actor: string; className?: string }) {
  return <span className={className ?? "font-medium text-foreground"}>{useActorName(actor)}</span>;
}
