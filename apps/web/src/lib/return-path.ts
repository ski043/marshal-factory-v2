const ORIGIN = "http://return-path.invalid";
const UNSAFE = /[\u0000-\u001f\u007f\\]/;
const REFUSED = /^\/(?:sign-in|account\/link\/[^/]+\/callback(?:\/|$))/;

const decoded = (path: string): string | null => {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
};

/**
 * A path on this site to come back to after sign-in, or null. Checks the path after URL normalization, since `/.//evil.test`
 * normalizes to `//evil.test`. A link callback is refused too: arriving there again would only replay a spent state.
 */
export function returnPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || UNSAFE.test(value)) return null;
  const url = new URL(value, ORIGIN);
  const path = `${url.pathname}${url.search}`;
  if (url.origin !== ORIGIN || path === "/" || path.startsWith("//") || UNSAFE.test(path)) return null;
  const pathname = decoded(url.pathname);
  return pathname === null || REFUSED.test(pathname) ? null : path;
}

export function signInPath(next: string | null): string {
  return next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in";
}
