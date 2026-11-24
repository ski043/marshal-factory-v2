import { z } from "zod";
import { type Fetch, gitHubCall } from "./http";

export const MANIFEST_FORM_URL = "https://github.com/settings/apps/new";
export const SETUP_PATH = "/setup/github-app";
export const CALLBACK_PATH = `${SETUP_PATH}/callback`;

/** The App reads and writes code and PRs and reads checks. It subscribes to no events, so it has no webhook until a receiver exists. */
export function appManifest(baseUrl: string, suffix: string) {
  const origin = new URL(baseUrl).origin;
  return {
    name: `Marshal Factory ${suffix}`,
    url: origin,
    redirect_url: `${origin}${CALLBACK_PATH}`,
    setup_url: `${origin}${SETUP_PATH}`,
    setup_on_update: true,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read" },
    default_events: [],
  } as const;
}

export const AppRegistration = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  html_url: z.url(),
  owner: z.object({ login: z.string().min(1) }),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().nullable(),
  pem: z.string().includes("PRIVATE KEY"),
});
export type AppRegistration = z.infer<typeof AppRegistration>;

/** The code is single-use and expires an hour after GitHub issues it. */
export const convertManifest = (code: string, fetchFn: Fetch = fetch): Promise<AppRegistration> =>
  gitHubCall(fetchFn, { method: "POST", path: `/app-manifests/${encodeURIComponent(code)}/conversions` }, AppRegistration);

export const installUrl = (slug: string) => `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

