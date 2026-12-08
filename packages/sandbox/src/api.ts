import type { SandboxCreateInput, SandboxSnapshotCreateInput, SandboxSnapshotDeleteInput, SandboxSnapshotGetInput } from "@renderinc/sdk";

export const SANDBOX_STATUSES = ["creating", "running", "suspending", "suspended", "resuming", "errored", "terminated"] as const;
export type SandboxStatus = (typeof SANDBOX_STATUSES)[number];

export interface SandboxApi {
  create(input: SandboxCreateInput): Promise<unknown>;
  get(sandboxId: string): Promise<unknown>;
  list(input: { status?: SandboxStatus[]; name?: string; limit?: number; cursor?: string }): Promise<unknown>;
  exec(sandboxId: string, command: string, ownerId?: undefined, signal?: AbortSignal): Promise<AsyncIterable<unknown>>;
  upload(sandboxId: string, path: string, data: string | Uint8Array): Promise<void>;
  download(sandboxId: string, path: string): Promise<unknown>;
  terminate(sandboxId: string): Promise<void>;
  listGroups(input: { limit?: number }): Promise<unknown>;
  snapshots: {
    create(input: SandboxSnapshotCreateInput): Promise<unknown>;
    get(input: SandboxSnapshotGetInput): Promise<unknown>;
    /** Render answers 204 for a snapshot already deleted or expired; sandboxes created from it keep running. */
    delete(input: SandboxSnapshotDeleteInput): Promise<void>;
  };
}

export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  return typeof error.statusCode === "number" ? error.statusCode : undefined;
}

/** The SDK answers an exec on a terminated sandbox with a 409 SandboxEndedError, not a 404. */
export function hasEnded(error: unknown): boolean {
  const status = statusOf(error);
  if (status === 404 || status === 410) return true;
  const ended = typeof error === "object" && error !== null && "sandboxStatus" in error ? error.sandboxStatus : undefined;
  return ended === "terminated" || ended === "errored";
}
