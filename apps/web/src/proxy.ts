import { type NextRequest, NextResponse } from "next/server";
import { auth, deniedPath, type OwnerCheck } from "./auth";
import { contentSecurityPolicy, NONCE_HEADER } from "./security";

/** The webhook authenticates by its signature: the owner gate would answer GitHub 401. */
const PUBLIC_PATHS = [/^\/sign-in(\/|$)/, /^\/api\/auth\//, /^\/api\/health$/, /^\/api\/github\/webhook$/];

export const isPublicPath = (pathname: string) => PUBLIC_PATHS.some((path) => path.test(pathname));

export function denied(url: URL, check: Exclude<OwnerCheck, { kind: "owner" }>): Response {
  if (url.pathname.startsWith("/api/")) return new NextResponse("Sign in as the owner.", { status: 401 });
  return NextResponse.redirect(new URL(deniedPath(check), url));
}

export async function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");
  const pass = () => {
    const headers = new Headers(request.headers);
    headers.set(NONCE_HEADER, nonce);
    headers.set("content-security-policy", policy);
    return NextResponse.next({ request: { headers } });
  };
  const response = isPublicPath(request.nextUrl.pathname) ? pass() : await gate(request, pass);
  response.headers.set("content-security-policy", policy);
  return response;
}

async function gate(request: NextRequest, pass: () => NextResponse): Promise<Response> {
  const check = await auth().enforceOwner(request.headers);
  return check.kind === "owner" ? pass() : denied(request.nextUrl, check);
}

/** `/api/llm` is the sandbox's model proxy: it authenticates by turn token, and the gate must not buffer its bodies. */
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|api/llm/).*)"] };
