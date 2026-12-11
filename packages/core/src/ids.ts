import { z } from "zod";

export const SOURCES = ["dashboard", "github", "linear", "slack"] as const;
export const Source = z.enum(SOURCES);
export type Source = z.infer<typeof Source>;

/** The sources the owner connects with credentials, and whose accounts a factory user can link. */
export const CONNECTED_SOURCES = ["linear", "slack"] as const satisfies readonly Source[];
export const ConnectedSource = z.enum(CONNECTED_SOURCES);
export type ConnectedSource = z.infer<typeof ConnectedSource>;

export const EXTERNAL_ID_MAX = 200;
const JOB_ID = new RegExp(`^(?:${SOURCES.join("|")}):\\S{1,${EXTERNAL_ID_MAX}}$`);

/** `<source>:<externalId>`, as in `linear:FAC-12` or `github:acme/web#42`. */
export const JobId = z.string().regex(JOB_ID, "expected <source>:<externalId>").brand<"JobId">();
export type JobId = z.infer<typeof JobId>;

export const jobId = (source: Source, externalId: string): JobId => JobId.parse(`${source}:${externalId}`);

/** The job's page on the dashboard, relative to its origin. */
export const jobPath = (job: string) => `/jobs/${encodeURIComponent(job)}`;

export const sourceOf = (id: JobId): Source => Source.parse(id.slice(0, id.indexOf(":")));

export const RepoFullName = z
  .string()
  .max(200)
  .regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name")
  .brand<"RepoFullName">();
export type RepoFullName = z.infer<typeof RepoFullName>;

/** 1 for a job's first attempt, 2 for its first retry. */
export const AttemptNumber = z.number().int().positive().brand<"AttemptNumber">();
export type AttemptNumber = z.infer<typeof AttemptNumber>;

export const SandboxId = z.string().regex(/^sbx-[a-z0-9]+$/, "expected sbx-…").brand<"SandboxId">();
export type SandboxId = z.infer<typeof SandboxId>;

export const SandboxGroupId = z.string().regex(/^sbg-[a-z0-9]+$/, "expected sbg-…").brand<"SandboxGroupId">();
export type SandboxGroupId = z.infer<typeof SandboxGroupId>;

export const SnapshotId = z.string().regex(/^snp-[a-z0-9]+$/, "expected snp-…").brand<"SnapshotId">();
export type SnapshotId = z.infer<typeof SnapshotId>;

export const ProvisionHash = z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest").brand<"ProvisionHash">();
export type ProvisionHash = z.infer<typeof ProvisionHash>;

export const BaseSnapshotBuildId = z.string().regex(/^base_[0-9a-f-]{36}$/, "expected base_<uuid>").brand<"BaseSnapshotBuildId">();
export type BaseSnapshotBuildId = z.infer<typeof BaseSnapshotBuildId>;

export const WarmSnapshotBuildId = z.string().regex(/^warm_[0-9a-f-]{36}$/, "expected warm_<uuid>").brand<"WarmSnapshotBuildId">();
export type WarmSnapshotBuildId = z.infer<typeof WarmSnapshotBuildId>;

export const TurnId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/, "expected a turn id")
  .brand<"TurnId">();
export type TurnId = z.infer<typeof TurnId>;
