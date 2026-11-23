import { AttemptNumber, jobId } from "@factory/core";
import { expect, test } from "bun:test";
import { attemptStream, parseStream } from "./streams";

test("an attempt stream splits on its last #, since a GitHub job id has one of its own", () => {
  const job = jobId("github", "acme/web#42");
  expect(parseStream(attemptStream(job, AttemptNumber.parse(2)))).toEqual({ kind: "attempt", job, attempt: AttemptNumber.parse(2) });
});
