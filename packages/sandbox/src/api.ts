import type { SandboxCreateInput, SandboxSnapshotCreateInput, SandboxSnapshotGetInput } from "@renderinc/sdk";

export const SANDBOX_STATUSES = ["creating", "running", "suspending", "suspended", "resuming", "errored", "terminated"] as const;
export type SandboxStatus = (typeof SANDBOX_STATUSES)[number];

/**
 * The part of the Render SDK's `SandboxesClient` the factory calls. Results are `unknown` because
 * `SandboxClient` parses every response; `packages/testing` fakes this interface.
 */
export interface SandboxApi {
  create(input: SandboxCreateInput): Promise<unknown>;
  get(sandboxId: string): Promise<unknown>;
  list(input: { status?: SandboxStatus[]; name?: string; limit?: number }): Promise<unknown>;
  exec(sandboxId: string, command: string, ownerId?: undefined, signal?: AbortSignal): Promise<AsyncIterable<unknown>>;
  upload(sandboxId: string, path: string, data: string | Uint8Array): Promise<void>;
  download(sandboxId: string, path: string): Promise<unknown>;
  terminate(sandboxId: string): Promise<void>;
  snapshots: {
    create(input: SandboxSnapshotCreateInput): Promise<unknown>;
    get(input: SandboxSnapshotGetInput): Promise<unknown>;
  };
}

/** The HTTP status the SDK attaches to `ClientError` and `ServerError`. */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  return typeof error.statusCode === "number" ? error.statusCode : undefined;
}
