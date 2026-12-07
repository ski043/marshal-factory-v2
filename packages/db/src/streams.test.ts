import { AttemptNumber, jobId } from "@factory/core";
import { expect, test } from "bun:test";
import { attemptStream, InvalidStream, memberStream, parseStream } from "./streams";

test("a member stream names one lowercase GitHub login and no job", () => {
  expect(parseStream(memberStream("mona-lisa"))).toEqual({ kind: "member", login: "mona-lisa" });
  for (const stream of ["member:Hubot", "member:", "member:-hubot", "member:a:b"]) expect(() => parseStream(stream)).toThrow(InvalidStream);
});

test("an attempt stream splits on its last #, since a GitHub job id has one of its own", () => {
  const job = jobId("github", "acme/web#42");
  expect(parseStream(attemptStream(job, AttemptNumber.parse(2)))).toEqual({ kind: "attempt", job, attempt: AttemptNumber.parse(2) });
});
