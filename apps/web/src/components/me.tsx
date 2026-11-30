"use client";

import type { Actor } from "@factory/core";
import { createContext, type ReactNode, use } from "react";

const Me = createContext<Actor | null>(null);

export function MeProvider({ me, children }: { me: Actor; children: ReactNode }) {
  return <Me value={me}>{children}</Me>;
}

/** The signed-in person, for jobActions. The dashboard layout provides it. */
export function useMe(): Actor {
  const me = use(Me);
  if (!me) throw new Error("useMe needs the dashboard layout's MeProvider");
  return me;
}
