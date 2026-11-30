import type { ReactNode } from "react";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { MeProvider } from "@/components/me";
import { SiteHeader } from "@/components/site-header";
import { requirePrincipal } from "../../principal";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const me = await requirePrincipal();
  return (
    <div className="min-h-dvh">
      <SiteHeader login={me.login} />
      <MeProvider me={{ actor: me.actor, role: me.role }}>
        <ActorNamesProvider names={{ [me.actor]: me.login }}>{children}</ActorNamesProvider>
      </MeProvider>
    </div>
  );
}
