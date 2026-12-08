export const NONCE_HEADER = "x-nonce";

/** Next.js puts this request's nonce on its own script tags when it finds the policy on the request. */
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
    // Chrome checks form-action against redirects too: a link form posts here and is redirected to Slack or Linear.
    "form-action 'self' https://github.com https://slack.com https://linear.app",
  ].join("; ");
}
