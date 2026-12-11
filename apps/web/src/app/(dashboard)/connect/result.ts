import { HARNESSES, isProviderId } from "@factory/core";

export const CONNECT_PATH = "/connect";

export type KeyFormState = { error: string | null };

const RESULTS: Record<string, (label: string) => string> = {
  saved: (label) => `${label} API key saved.`,
  token_saved: (label) => `${label} subscription token saved.`,
  disconnected: (label) => `${label} disconnected. Its credential is deleted.`,
  not_connected: (label) => `${label} was not connected, so nothing changed.`,
};

export function noticeOf(result: unknown, provider: unknown): string | null {
  const notice = typeof result === "string" ? RESULTS[result] : undefined;
  return notice && isProviderId(provider) ? notice(HARNESSES[provider].label) : null;
}
