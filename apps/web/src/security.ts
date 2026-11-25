export const NONCE_HEADER = "x-nonce";

/**
 * Scripts run only with this request's nonce, which Next.js puts on its own script tags when it finds the policy on the
 * request. 'strict-dynamic' lets those scripts load the app's chunks. The GitHub App manifest form posts to github.com.
 */
export function contentSecurityPolicy(nonce: string, dev: boolean): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self' https://github.com",
  ].join("; ");
}
