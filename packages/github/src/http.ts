import { z } from "zod";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

export const GitSha = z.string().regex(/^[0-9a-f]{40}$/, "expected a 40-character git sha");

const FieldError = z.union([z.string(), z.object({ resource: z.string(), field: z.string(), code: z.string(), message: z.string() }).partial()]);
const ErrorBody = z.object({ message: z.string(), errors: z.array(FieldError), documentation_url: z.string() }).partial();
const DETAIL_MAX = 1_000;

function errorDetail(text: string): string {
  const parsed = ErrorBody.safeParse(safeJson(text));
  if (!parsed.success) return "";
  const { message, errors, documentation_url } = parsed.data;
  const parts = [message, errors?.length ? `errors ${JSON.stringify(errors)}` : undefined, documentation_url ? `see ${documentation_url}` : undefined];
  return parts.filter(Boolean).join("; ").slice(0, DETAIL_MAX);
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`GitHub ${method} ${path} returned ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubError";
  }
}

export interface GitHubRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  authorization?: string;
  body?: unknown;
}

export async function gitHubCall<S extends z.ZodType>(fetchFn: Fetch, request: GitHubRequest, schema: S): Promise<z.output<S>> {
  const response = await fetchFn(`${GITHUB_API}${request.path}`, {
    method: request.method,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "marshal-factory",
      ...(request.authorization ? { authorization: request.authorization } : {}),
      ...(request.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new GitHubError(response.status, request.method, request.path, errorDetail(text));
  const parsed = schema.safeParse(safeJson(text));
  if (!parsed.success) throw new Error(`GitHub ${request.method} ${request.path} returned an unexpected body: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const repoPath = (repo: string) => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
