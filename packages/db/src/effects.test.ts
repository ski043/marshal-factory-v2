import { AttemptNumber, type Effect, type JobId, noteEffectId, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, NO_LIMIT, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { effectLanded, failEffect, finishEffect, startEffect } from "./effects";
import { loadJobProgress } from "./job-progress";
import { claimJob } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { seedRepo } from "./repos";

describeDb("effectLanded", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, RepoFullName.parse("acme/web"));
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const claim = async () => (await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Add a README", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT)).job;
  const noteOf = (job: JobId): Effect => {
    const note = { kind: "retried", attempt: AttemptNumber.parse(2) } as const;
    return { op: "source_note", id: noteEffectId(job, note), note };
  };
  const progress = (job: JobId) => loadJobProgress(pg.db, job, NO_LIMIT);

  test("an effect has landed once it finishes, and not while it runs or waits to retry", async () => {
    const job = await claim();
    const effect = noteOf(job);
    expect(await effectLanded(pg.db, job, effect.id), "never started").toBe(false);
    expect(await startEffect(pg.db, await progress(job), effect, 1, "trn-1", new Date())).toBe("recorded");
    expect(await effectLanded(pg.db, job, effect.id), "in flight").toBe(false);
    await failEffect(pg.db, await progress(job), effect, 1, "GitHub answered 502", new Date(Date.now() + 60_000));
    expect(await effectLanded(pg.db, job, effect.id), "a retry is due").toBe(false);
    await finishEffect(pg.db, await progress(job), effect, 2, { kind: "commented", commentId: 7, action: "created" });
    expect(await effectLanded(pg.db, job, effect.id)).toBe(true);
  });

  test("an effect that gave up or was refused has not landed, and another job's effect never counts", async () => {
    const job = await claim();
    const other = await claim();
    const effect = noteOf(job);
    await startEffect(pg.db, await progress(job), effect, 1, "trn-1", new Date());
    await failEffect(pg.db, await progress(job), effect, 1, "GitHub answered 502", null);
    expect(await effectLanded(pg.db, job, effect.id), "gave up").toBe(false);
    const refused = await claim();
    const refusedNote = noteOf(refused);
    await startEffect(pg.db, await progress(refused), refusedNote, 1, "trn-1", new Date());
    await finishEffect(pg.db, await progress(refused), refusedNote, 1, { kind: "refused", reasons: ["GitHub answered 403"] });
    expect(await effectLanded(pg.db, refused, refusedNote.id), "refused").toBe(false);
    expect(await effectLanded(pg.db, other, noteOf(other).id)).toBe(false);
  });
});
