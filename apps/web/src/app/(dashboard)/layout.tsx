import type { ReactNode } from "react";
import { SiteHeader } from "@/components/site-header";
import { requireOwner } from "../../owner";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const owner = await requireOwner();
  return (
    <div className="min-h-dvh">
      <SiteHeader login={owner.githubLogin} />
      {children}
    </div>
  );
}
