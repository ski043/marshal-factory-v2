import type { LensRefusal, Rev } from "@factory/driver/lens";
import { useCallback, useEffect, useState } from "react";

/** Refusals the route adds to the Lens's own, and `network` when no answer arrived. */
export type LensProblem = LensRefusal | "role" | "bad_request" | "network";

export type LensAnswer<T> = { ok: true; attempt: number; value: T; takenAt: string } | { ok: false; refusal: LensProblem; detail: string };

/** `last` keeps the previous answer on screen while a Refresh runs. */
export type LensRead<T> = { phase: "loading"; last: LensAnswer<T> | null } | { phase: "done"; answer: LensAnswer<T> };

export type LensRequest = { kind: "diff" } | { kind: "tree"; rev: Rev } | { kind: "file"; rev: Rev; path: string };

export function lensUrl(job: string, request: LensRequest): string {
  const query = new URLSearchParams();
  if (request.kind !== "diff") query.set("rev", request.rev);
  if (request.kind === "file") query.set("path", request.path);
  const search = query.size > 0 ? `?${query}` : "";
  return `/api/jobs/${encodeURIComponent(job)}/lens/${request.kind}${search}`;
}

const isAnswer = (body: unknown): body is LensAnswer<unknown> =>
  typeof body === "object" && body !== null && "ok" in body && (body.ok === true ? "value" in body : "refusal" in body && typeof body.refusal === "string");

async function fetchLens<T>(url: string, signal: AbortSignal): Promise<LensAnswer<T>> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", signal });
  } catch (error) {
    if (signal.aborted) throw error;
    return { ok: false, refusal: "network", detail: error instanceof Error ? error.message : String(error) };
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    if (response.status === 401) return { ok: false, refusal: "role", detail: text };
  }
  if (isAnswer(body)) return body as LensAnswer<T>;
  return { ok: false, refusal: "network", detail: `The server answered ${response.status}.` };
}

/** The count of Refresh presses in a tab, which every read in the tab follows. */
export function useRefresh(): [presses: number, refresh: () => void] {
  const [presses, setPresses] = useState(0);
  return [presses, useCallback(() => setPresses((n) => n + 1), [])];
}

/** Reads when the caller mounts, when `url` changes, and when `presses` grows. Never on a timer or a feed event: any exec resets a sandbox's idle clock. */
export function useLensRead<T>(url: string, presses: number): LensRead<T> | null {
  const [state, setState] = useState<{ url: string; read: LensRead<T> } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    setState((current) => {
      const same = current?.url === url ? current.read : null;
      return { url, read: { phase: "loading", last: same?.phase === "done" ? same.answer : (same?.last ?? null) } };
    });
    fetchLens<T>(url, abort.signal).then(
      (answer) => setState({ url, read: { phase: "done", answer } }),
      () => {},
    );
    return () => abort.abort();
  }, [url, presses]);

  return state?.url === url ? state.read : null;
}
