import type { ReactNode } from "react";
import { ActorNamesProvider } from "@/components/activity/actor-names";
import { SiteHeader } from "@/components/site-header";
import { requirePrincipal } from "../../principal";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const me = await requirePrincipal();
  return (
    <div className="min-h-dvh">
      <SiteHeader login={me.login} />
      <ActorNamesProvider names={{ [me.actor]: me.login }}>{children}</ActorNamesProvider>
    </div>
  );
}
