import { expect, test } from "bun:test";
import { GitHubError, gitHubCall } from "./http";
import { z } from "zod";

const answering = (status: number, body: unknown) => async () => Response.json(body, { status });

test("a GitHub error names each field error and the documentation link, and never the token", async () => {
  const body = {
    message: "Validation Failed",
    errors: [{ resource: "PullRequest", field: "head", code: "invalid" }, "a plain string error"],
    documentation_url: "https://docs.github.com/rest/pulls/pulls#create-a-pull-request",
    status: "422",
  };
  const call = gitHubCall(answering(422, body), { method: "POST", path: "/repos/o/r/pulls", authorization: "token ghs_secret123", body: { head: "factory/x" } }, z.unknown());

  const error = await call.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(GitHubError);
  expect((error as GitHubError).message).toBe(
    'GitHub POST /repos/o/r/pulls returned 422: Validation Failed; errors [{"resource":"PullRequest","field":"head","code":"invalid"},"a plain string error"]; see https://docs.github.com/rest/pulls/pulls#create-a-pull-request',
  );
  expect((error as GitHubError).message).not.toContain("ghs_secret123");
});

test("an error body that is not JSON leaves only the status", async () => {
  const call = gitHubCall(async () => new Response("<html>bad gateway</html>", { status: 502 }), { method: "GET", path: "/app" }, z.unknown());

  await expect(call).rejects.toThrow(/^GitHub GET \/app returned 502$/);
});
