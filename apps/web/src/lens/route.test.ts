import { AttemptNumber, type JobId, principalOf, SandboxId } from "@factory/core";
import type { AttemptSandbox } from "@factory/db";
import type { Lens } from "@factory/driver/lens";
import { describe, expect, test } from "bun:test";
import { lensReads } from "./reads";
import { lensResponse, type LensRouteDeps } from "./route";

const SLOT: AttemptSandbox = { attempt: AttemptNumber.parse(1), sandboxId: SandboxId.parse("sbx-abc"), workspace: "/workspace/FAC-1", base: "a".repeat(40) };
const takenAt = new Date("2026-11-29T12:00:00Z");

function deps(over: Partial<LensRouteDeps> = {}) {
  const calls: string[] = [];
  const lens: Lens = {
    diff: async () => (calls.push("diff"), { ok: true, value: { base: SLOT.base, files: [], omitted: 0, truncated: false }, takenAt }),
    tree: async (_slot, rev) => (calls.push(`tree:${rev}`), { ok: true, value: { rev, entries: [], truncated: false }, takenAt }),
    file: async (_slot, path, rev) => (calls.push(`file:${rev}:${path}`), { ok: false, refusal: "not_found", detail: "gone" }),
  };
  const slots: (string | number | undefined)[] = [];
  return {
    calls,
    slots,
    deps: {
      principal: async () => OWNER,
      slotOf: async (job: JobId, attempt?: AttemptNumber) => (slots.push(job, attempt), SLOT),
      lens: async () => lens,
      reads: lensReads({ now: () => 0, cacheMs: 0, concurrent: 4 }),
      ...over,
    } satisfies LensRouteDeps,
  };
}

const get = (url: string, d: LensRouteDeps, kind = url.split("/lens/")[1]?.split("?")[0] ?? "") => lensResponse(new Request(`http://factory.test${url}`), { id: "dashboard%3Aabc", kind }, d);

const OWNER = principalOf({ id: "owner1", githubLogin: "octocat" }, "owner");

describe("the Lens route", () => {
  test("a member principal may read a sandbox, as can(member, read_sandbox) says", async () => {
    const { deps: d, calls } = deps();
    const member = { ...d, principal: async () => principalOf({ id: "member1", githubLogin: "hubot" }, "member") };
    expect((await get("/api/jobs/x/lens/diff", member)).status).toBe(200);
    expect(calls).toEqual(["diff"]);
  });

  test("a diff, a tree and a file answer the Lens result with no-store", async () => {
    const { deps: d, calls, slots } = deps();
    const diff = await get("/api/jobs/x/lens/diff", d);
    expect(diff.status).toBe(200);
    expect(diff.headers.get("cache-control")).toBe("no-store");
    expect(await diff.json()).toEqual({ attempt: 1, ok: true, value: { base: SLOT.base, files: [], omitted: 0, truncated: false }, takenAt: takenAt.toISOString() });
    expect(await (await get("/api/jobs/x/lens/tree?rev=base&attempt=2", d)).json()).toMatchObject({ ok: true, value: { rev: "base" } });
    expect(await (await get("/api/jobs/x/lens/file?path=src/a.ts", d)).json()).toEqual({ attempt: 1, ok: false, refusal: "not_found", detail: "gone" });
    expect(calls).toEqual(["diff", "tree:base", "file:work:src/a.ts"]);
    expect(slots).toEqual(["dashboard:abc", undefined, "dashboard:abc", 2, "dashboard:abc", undefined]);
  });

  test("no owner is 401, a bad kind, path or attempt is 400, and no sandbox is 404", async () => {
    expect((await get("/api/jobs/x/lens/diff", deps({ principal: async () => null }).deps)).status).toBe(401);
    const { deps: d, calls } = deps();
    for (const url of ["/api/jobs/x/lens/shell", "/api/jobs/x/lens/file", "/api/jobs/x/lens/file?path=../etc/passwd", "/api/jobs/x/lens/file?path=/etc/passwd", "/api/jobs/x/lens/diff?attempt=0", "/api/jobs/x/lens/diff?cmd=ls"]) {
      expect((await get(url, d)).status, url).toBe(400);
    }
    expect(calls).toEqual([]);
    expect(await (await get("/api/jobs/x/lens/diff", deps({ slotOf: async () => null }).deps)).json()).toMatchObject({ ok: false, refusal: "no_sandbox" });
  });
});
