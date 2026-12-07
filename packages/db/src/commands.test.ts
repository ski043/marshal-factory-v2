import { actorOf, RepoFullName } from "@factory/core";
import { commandOutput, commandRequested } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendCommandOutput, type CommandRef, loadCommandRun, recordCommandFact } from "./commands";
import { loadJobProgress } from "./job-progress";
import { claimJob, commandIdOf } from "./jobs";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { readJob, readStream } from "./read";
import { seedRepo } from "./repos";
import { insertEvents } from "./store";
import { attemptStream, commandStream } from "./streams";

describeDb("command facts and output on Postgres", () => {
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

  async function requestedCommand(): Promise<CommandRef> {
    const c = started(await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Run the tests", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT));
    const requestId = randomUUID();
    const id = commandIdOf(c.job, c.attempt, requestId);
    await pg.db.transaction((tx) => insertEvents(tx, attemptStream(c.job, c.attempt), [{ type: commandRequested, source: "web", payload: { id, text: "bun test", by: actorOf("alice"), request_id: requestId }, idempotencyKey: `command-requested:${id}` }]));
    return { job: c.job, attempt: c.attempt, id };
  }

  test("output lands in seq order on the command stream, a resent chunk is not doubled, and the job feed carries it", async () => {
    const command = await requestedCommand();
    expect(await appendCommandOutput(pg.db, command, 0, [{ stream: "out", text: "1 pass\n" }, { stream: "err", text: "warn\n" }])).toBe(2);
    expect(await appendCommandOutput(pg.db, command, 1, [{ stream: "err", text: "warn\n" }, { stream: "out", text: "done\n" }]), "a resend from seq 1 stores only seq 2").toBe(3);
    const lines = (await readStream(pg.db, commandStream(command.job, command.attempt, command.id))).map((e) => commandOutput.payload.parse(e.payload));
    expect(lines.map(({ seq, stream, text }) => ({ seq, stream, text }))).toEqual([
      { seq: 0, stream: "out", text: "1 pass\n" },
      { seq: 1, stream: "err", text: "warn\n" },
      { seq: 2, stream: "out", text: "done\n" },
    ]);
    const feed = await readJob(pg.db, command.job);
    expect(feed.filter((e) => e.type === commandOutput.type)).toHaveLength(3);
  });

  test("the first end of a command wins, a fenced start after the end conflicts, and the progress fold sees the run", async () => {
    const command = await requestedCommand();
    const loaded = await loadJobProgress(pg.db, command.job, NO_LIMIT);
    expect(loaded.commands.open).toMatchObject({ id: command.id, runId: null });
    expect(await recordCommandFact(pg.db, command, { kind: "started", runId: "trn-cmd" }, loaded.attempt.version)).toBe("recorded");
    expect((await loadJobProgress(pg.db, command.job, NO_LIMIT)).commands.open).toMatchObject({ id: command.id, runId: "trn-cmd" });
    expect(await recordCommandFact(pg.db, command, { kind: "started", runId: "trn-cmd" }, loaded.attempt.version), "the same start again").toBe("already");
    expect(await recordCommandFact(pg.db, command, { kind: "ended", outcome: "ok", exitCode: 0, bytes: 7, truncated: false })).toBe("recorded");
    const before = await loadJobProgress(pg.db, command.job, NO_LIMIT);
    expect(await recordCommandFact(pg.db, command, { kind: "ended", outcome: "lost", exitCode: null, bytes: 0, truncated: false }, before.attempt.version), "the reactor's lost comes second").toBe("already");
    expect(before.commands.open).toBeNull();
    expect(before.commands.unpushed).toEqual([{ id: command.id, text: "bun test", by: actorOf("alice"), outcome: "ok", exitCode: 0 }]);
    expect(await loadCommandRun(pg.db, command)).toMatchObject({ text: "bun test", ended: true });

    const other = await requestedCommand();
    const stale = await loadJobProgress(pg.db, other.job, NO_LIMIT);
    await recordCommandFact(pg.db, other, { kind: "ended", outcome: "lost", exitCode: null, bytes: 0, truncated: false });
    expect(await recordCommandFact(pg.db, other, { kind: "started", runId: "trn-late" }, stale.attempt.version), "a start decided before the end is fenced out").toBe("conflict");
  });
});
