import { type GitHubApp, webhookUrl } from "@factory/github";

export type HookState = { kind: "here"; url: string } | { kind: "elsewhere"; url: string } | { kind: "missing" } | { kind: "unknown"; error: string };

/** Read on its own: a failing GET /app/hook/config must not hide the permissions checklist. */
export async function readHookState(app: Pick<GitHubApp, "hook">, origin: string, signal?: AbortSignal): Promise<HookState> {
  try {
    const hook = await app.hook(signal);
    if (!hook) return { kind: "missing" };
    return hook.url === webhookUrl(origin) ? { kind: "here", url: hook.url } : { kind: "elsewhere", url: hook.url };
  } catch (error) {
    return { kind: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
}
