import { boardCard } from "@factory/core";
import { listBoard, resolveActors } from "@factory/db";
import type { ReactNode } from "react";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { SiteHeader } from "@/components/site-header";
import { BoardProvider } from "../../live/board-provider";
import { requirePrincipal } from "../../principal";
import { db } from "../../services";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const me = await requirePrincipal();
  const readAt = new Date();
  const cards = (await listBoard(db().db, undefined, readAt)).map((row) => boardCard(row, readAt));
  const drivers = await resolveActors(db().db, [...new Set(cards.flatMap((card) => (card.driver ? [card.driver.by] : [])))]);
  return (
    <div className="min-h-dvh">
      <BoardProvider initial={cards} readAt={readAt.getTime()}>
        <SiteHeader login={me.login} role={me.role} />
        <MeProvider me={{ actor: me.actor, role: me.role }}>
          <ActorNamesProvider names={{ ...drivers, [me.actor]: me.login }}>{children}</ActorNamesProvider>
        </MeProvider>
      </BoardProvider>
    </div>
  );
}
