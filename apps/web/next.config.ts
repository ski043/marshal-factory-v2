import type { NextConfig } from "next";

/** The Content-Security-Policy carries a per-request nonce, so `src/proxy.ts` sets it. */
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
];

const config: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ["@factory/core", "@factory/db", "@factory/events", "@factory/github", "@factory/sandbox"],
  headers: async () => [{ source: "/:path*", headers: SECURITY_HEADERS }],
};

export default config;
