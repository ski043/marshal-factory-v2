"use client";

import { parseActor } from "@factory/core";
import { createContext, type ReactNode, use } from "react";

const ActorNames = createContext<Readonly<Record<string, string>>>({});

export function ActorNamesProvider({ names, children }: { names: Readonly<Record<string, string>>; children: ReactNode }) {
  const outer = use(ActorNames);
  return <ActorNames value={{ ...outer, ...names }}>{children}</ActorNames>;
}

export function useActorName(actor: string): string {
  const names = use(ActorNames);
  const name = names[actor];
  if (name) return name;
  const ref = parseActor(actor);
  if (ref.kind === "legacy") return ref.login;
  if (ref.kind === "github") return `@${ref.login}`;
  return ref.kind === "factory" ? "The factory" : "Someone";
}

export function Who({ actor, className }: { actor: string; className?: string }) {
  return <span className={className ?? "font-medium text-foreground"}>{useActorName(actor)}</span>;
}
