import { GitHubError, GrantMissing, GraphQLRefused, UnexpectedBody } from "@factory/github";

/**
 * A refusal is GitHub saying no (a lost grant, a suspended installation, a renamed repo); an outage is the path to
 * GitHub failing (5xx, a rate limit the retries outlasted, a non-JSON body, a timeout, or a fetch error carrying a
 * transport code such as ConnectionRefused, EPROTO or a TLS CERT_ code). GraphQL refuses on a 200, and its rate limit is an
 * error type there. Null is neither: a bug, to rethrow.
 */
export function readFailureOf(error: unknown): "refused" | "outage" | null {
  if (error instanceof GrantMissing) return "refused";
  if (error instanceof GitHubError) return error.status >= 500 || error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message)) ? "outage" : "refused";
  if (error instanceof GraphQLRefused) return error.rateLimited ? "outage" : "refused";
  if (error instanceof UnexpectedBody) return "outage";
  if (!(error instanceof Error)) return null;
  if (error.name === "TimeoutError" || error.name === "AbortError") return "outage";
  return typeof (error as { code?: unknown }).code === "string" ? "outage" : null;
}
