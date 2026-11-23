import { z } from "zod";

export const SOURCES = ["dashboard", "github", "linear", "slack"] as const;
export const Source = z.enum(SOURCES);
export type Source = z.infer<typeof Source>;

export const EXTERNAL_ID_MAX = 200;
const JOB_ID = new RegExp(`^(?:${SOURCES.join("|")}):\\S{1,${EXTERNAL_ID_MAX}}$`);

/** `<source>:<externalId>`, as in `linear:FAC-12` or `github:acme/web#42`. */
export const JobId = z.string().regex(JOB_ID, "expected <source>:<externalId>").brand<"JobId">();
export type JobId = z.infer<typeof JobId>;

export const jobId = (source: Source, externalId: string): JobId => JobId.parse(`${source}:${externalId}`);

export const sourceOf = (id: JobId): Source => Source.parse(id.slice(0, id.indexOf(":")));

/** A GitHub full name, `owner/name`. */
export const RepoFullName = z
  .string()
  .max(200)
  .regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name")
  .brand<"RepoFullName">();
export type RepoFullName = z.infer<typeof RepoFullName>;

/** 1 for a job's first attempt, 2 for its first retry. */
export const AttemptNumber = z.number().int().positive().brand<"AttemptNumber">();
export type AttemptNumber = z.infer<typeof AttemptNumber>;
