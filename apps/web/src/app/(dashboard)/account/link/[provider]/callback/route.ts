import { type NextRequest, NextResponse } from "next/server";
import { accountNotice, linkDeps, providerOf } from "../../../../../../identity-links/deps";
import { finishLink } from "../../../../../../identity-links/link-flow";
import { requirePrincipal } from "../../../../../../principal";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, { params }: { params: Promise<{ provider: string }> }): Promise<Response> {
  const me = await requirePrincipal();
  const provider = providerOf((await params).provider);
  const query = request.nextUrl.searchParams;
  const outcome = await finishLink(await linkDeps(provider), provider, { userId: me.id, sessionId: me.sessionId }, { state: query.get("state"), code: query.get("code") });
  console.info(JSON.stringify({ level: "info", msg: "identity link callback", provider, outcome }));
  return NextResponse.redirect(accountNotice(provider, outcome), 303);
}
