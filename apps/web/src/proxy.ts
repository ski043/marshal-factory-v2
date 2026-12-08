import { type NextRequest, NextResponse } from "next/server";
import { auth, deniedPath, type NotAdmitted } from "./auth";
import { returnPath, signInPath } from "./lib/return-path";
import { contentSecurityPolicy, NONCE_HEADER } from "./security";

const PUBLIC_PATHS = [/^\/sign-in(\/|$)/, /^\/api\/auth\//, /^\/api\/health$/, /^\/api\/github\/webhook$/, /^\/api\/slack\/(commands|interactions)$/];

export const isPublicPath = (pathname: string) => PUBLIC_PATHS.some((path) => path.test(pathname));

export function denied(url: URL, denial: NotAdmitted): Response {
  if (url.pathname.startsWith("/api/")) return new NextResponse("Sign in.", { status: 401 });
  const path = denial.kind === "signed_out" ? signInPath(returnPath(`${url.pathname}${url.search}`)) : deniedPath(denial);
  return NextResponse.redirect(new URL(path, url));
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
  const admission = await auth().admit(request.headers);
  return admission.kind === "admitted" ? pass() : denied(request.nextUrl, admission);
}

/** `/api/llm` is the sandbox's model proxy: it authenticates by turn token, and the gate must not buffer its bodies. */
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|api/llm/).*)"] };
