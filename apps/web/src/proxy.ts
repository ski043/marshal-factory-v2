import { type NextRequest, NextResponse } from "next/server";
import { auth, deniedPath } from "./auth";

const PUBLIC_PATHS = [/^\/sign-in(\/|$)/, /^\/api\/auth\//, /^\/api\/health$/];

export const isPublicPath = (pathname: string) => PUBLIC_PATHS.some((path) => path.test(pathname));

/** Gates every route but the public ones, so a new page is owner-only unless it is added to PUBLIC_PATHS. */
export async function proxy(request: NextRequest) {
  if (isPublicPath(request.nextUrl.pathname)) return NextResponse.next();
  const check = await auth().checkOwner(request.headers);
  if (check.kind === "owner") return NextResponse.next();
  return NextResponse.redirect(new URL(deniedPath(check), request.url));
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
