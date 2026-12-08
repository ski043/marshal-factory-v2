import { DEFAULT_SETTINGS, jobIdOf, linearActor, type RefOf, RepoFullName, type RunStatus, type SourceRef, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, readStream, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { SourceEvent } from "./events";
import { ingest, type IngestDeps } from "./ingest";
import { defineLink, type SourceThread } from "./link";

const repo = RepoFullName.parse("acme/web");
const jan = { source: "linear", id: "7d3e1f0a-2b4c-4d6e-8f1a-3c5e7a9b1d20", name: "Jan Marshal" } as const;

const tasks: TaskStarter = { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async (): Promise<RunStatus> => "running", cancel: async () => "canceled" };

function memoryLink() {
  const threads = new Map<string, SourceThread>();
  const posts: { issue: string; marker: string; body: string }[] = [];
  const link = defineLink("linear", {
    verify: async (user) => ({ actor: linearActor(user.id, user.name), role: "member" }),
    current: async (ref) => threads.get(ref.issue) ?? { open: false, filed: false, fileable: false, title: "", body: "", repo: null },
    post: async (ref, marker, body) => {
      posts.push({ issue: ref.issue, marker, body });
      return { commentId: randomUUID(), action: "created" };
    },
    note: async () => ({ commentId: randomUUID(), action: "created" }),
    refusal: (reason) => `refused: ${reason}`,
  });
  return { threads, posts, link };
}

describeDb("ingest through the source seam", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, repo);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const world = () => {
    const memory = memoryLink();
    const deps: IngestDeps = { db: pg.db, tasks: async () => tasks, settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 }, links: { linear: memory.link } };
    return { ...memory, deps };
  };
  const issue = (): RefOf<"linear"> => ({ source: "linear", issue: randomUUID() });
  const filing = (ref: SourceRef): SourceEvent => ({ kind: "file", ref, repo: null, task: "as delivered", by: jan });
  const thread = (over: Partial<SourceThread> = {}): SourceThread => ({ open: true, filed: true, fileable: true, title: "Fix the login bug", body: "", repo, ...over });
  const jobOf = async (ref: SourceRef) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIdOf(ref))))[0];

  test("a thread that routes to no repo is refused in the source's words, once per thread, and nothing is claimed", async () => {
    const w = world();
    const ref = issue();
    w.threads.set(ref.issue, thread({ repo: null }));
    expect(await ingest(w.deps, filing(ref))).toEqual({ kind: "refused", ref, reason: "no_repo" });
    expect(w.posts).toEqual([{ issue: ref.issue, marker: `refused:no_repo:${ref.issue}`, body: "refused: no_repo" }]);
    expect(await jobOf(ref)).toBeUndefined();
  });

  test("an open, filed thread the source says may not file now is withdrawn, with no comment", async () => {
    const w = world();
    const ref = issue();
    w.threads.set(ref.issue, thread({ fileable: false }));
    expect(await ingest(w.deps, filing(ref))).toEqual({ kind: "dropped", why: "withdrawn" });
    expect(w.posts).toEqual([]);
    expect(await jobOf(ref)).toBeUndefined();
  });

  test("a thread's repo routes the claim, and the job is claimed as the Linear user who filed it", async () => {
    const w = world();
    const ref = issue();
    w.threads.set(ref.issue, thread());
    const claimed = await ingest(w.deps, filing(ref));
    expect(claimed).toEqual({ kind: "claimed", job: jobIdOf(ref) });
    expect(await jobOf(ref)).toMatchObject({ repo, task: "Fix the login bug" });
    expect(await readStream(pg.db, `job:${jobIdOf(ref)}`)).toContainEqual(expect.objectContaining({ type: "job.claimed", source: linearActor(jan.id, jan.name) }));
  });

  test("a source with no link drops its events, and a link never takes another source's thread", async () => {
    const w = world();
    const github: RefOf<"github"> = { source: "github", repo, number: 1 };
    expect(await ingest(w.deps, { kind: "file", ref: github, repo, task: "x", by: { source: "github", id: 1, login: "octocat" } })).toEqual({ kind: "dropped", why: "not_connected" });
    expect(() => w.link.current(github)).toThrow("the linear link was handed a github thread");
  });
});
