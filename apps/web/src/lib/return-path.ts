const ORIGIN = "http://return-path.invalid";

/** A path on this site to come back to after sign-in, or null. Anything that could leave the site, such as `//evil.test`, is refused. */
export function returnPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  const url = new URL(value, ORIGIN);
  if (url.origin !== ORIGIN || url.pathname.startsWith("/sign-in")) return null;
  const path = `${url.pathname}${url.search}`;
  return path === "/" ? null : path;
}

export function signInPath(next: string | null): string {
  return next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in";
}
