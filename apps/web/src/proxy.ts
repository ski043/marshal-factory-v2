import { type NextRequest, NextResponse } from "next/server";
import { auth, deniedPath, type OwnerCheck } from "./auth";

const PUBLIC_PATHS = [/^\/sign-in(\/|$)/, /^\/api\/auth\//, /^\/api\/health$/];

export const isPublicPath = (pathname: string) => PUBLIC_PATHS.some((path) => path.test(pathname));

/** A page goes to sign-in; an API call gets a 401, since an EventSource or fetch can't follow a sign-in page. */
export function denied(url: URL, check: Exclude<OwnerCheck, { kind: "owner" }>): Response {
  if (url.pathname.startsWith("/api/")) return new NextResponse("Sign in as the owner.", { status: 401 });
  return NextResponse.redirect(new URL(deniedPath(check), url));
}

export async function proxy(request: NextRequest) {
  if (isPublicPath(request.nextUrl.pathname)) return NextResponse.next();
  const check = await auth().enforceOwner(request.headers);
  if (check.kind === "owner") return NextResponse.next();
  return denied(request.nextUrl, check);
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
