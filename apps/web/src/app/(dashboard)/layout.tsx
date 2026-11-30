import { boardCard } from "@factory/core";
import { listBoard } from "@factory/db";
import type { ReactNode } from "react";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { SiteHeader } from "@/components/site-header";
import { BoardProvider } from "../../live/board-provider";
import { requirePrincipal } from "../../principal";
import { db } from "../../services";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const me = await requirePrincipal();
  const cards = (await listBoard(db().db)).map((row) => boardCard(row));
  return (
    <div className="min-h-dvh">
      <BoardProvider initial={cards}>
        <SiteHeader login={me.login} />
        <MeProvider me={{ actor: me.actor, role: me.role }}>
          <ActorNamesProvider names={{ [me.actor]: me.login }}>{children}</ActorNamesProvider>
        </MeProvider>
      </BoardProvider>
    </div>
  );
}
