import { NextResponse } from "next/server";
import { accountNotice, linkDeps, providerOf } from "../../../../../identity-links/deps";
import { startLink } from "../../../../../identity-links/link-flow";
import { requirePrincipal } from "../../../../../principal";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ provider: string }> }): Promise<Response> {
  const me = await requirePrincipal();
  const provider = providerOf((await params).provider);
  const authorize = await startLink(await linkDeps(provider), provider, { userId: me.id, sessionId: me.sessionId });
  return NextResponse.redirect(authorize ?? accountNotice(provider, "not_connected"), 303);
}
