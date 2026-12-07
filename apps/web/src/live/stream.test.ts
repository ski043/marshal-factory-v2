import { formatCursor, isAfter, JOB_START, jobId, parseCursor, RepoFullName } from "@factory/core";
import { appendTurnLines, type Claimed, claimJob, createDatabase, type Database, type FeedEvent, readJobFeed, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import type { ParsedLine } from "@factory/events";
import { describeDb, freshDatabase, NO_LIMIT, started, type Started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pg from "pg";
import { createAuth } from "../auth";
import { OCTOCAT, signIn } from "../test-sign-in";
import { FEED_PAGE, FEED_TIMING, type FeedTiming } from "./feed-stream";
import { createHub, type JobHub } from "./hub";
import { loadJobView, loadOlderRows } from "./job-view";
import { EMPTY_VIEW, foldFeed, TIMELINE_WINDOW, withOlder } from "./timeline";
import { type StreamDeps, streamJob } from "./stream-route";

const AUTH = { secret: "test-secret-at-least-thirty-two-characters", baseURL: "http://factory.test", github: { clientId: "id", clientSecret: "secret" }, ownerLogin: "octocat", ownerId: undefined };
const notice = (seq: number): ParsedLine => ({ kind: "event", seq, event: { type: "driver.notice", payload: { level: "info", code: `n${seq}`, message: "" } } });

type Frame = { id?: string; data?: string; retry?: number; comment?: string };

function frames(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  // A read that outlives a timed-out wait still holds the next chunk, so the next wait takes it over.
  let pending: ReturnType<typeof reader.read> | null = null;
  return async function next(timeoutMs = 3_000): Promise<Frame | "timeout"> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const frame: Frame = {};
        for (const line of raw.split("\n")) {
          if (line.startsWith(":")) frame.comment = line.slice(1).trim();
          else if (line.startsWith("id: ")) frame.id = line.slice(4);
          else if (line.startsWith("data: ")) frame.data = line.slice(6);
          else if (line.startsWith("retry: ")) frame.retry = Number(line.slice(7));
        }
        return frame;
      }
      const left = deadline - Date.now();
      if (left <= 0) return "timeout";
      pending ??= reader.read();
      const chunk = await Promise.race([pending, Bun.sleep(left).then(() => "timeout" as const)]);
      if (chunk === "timeout") return "timeout";
      pending = null;
      if (chunk.done) throw new Error("stream closed");
      buffer += chunk.value;
    }
  };
}

async function nextEvent(next: ReturnType<typeof frames>, timeoutMs = 3_000): Promise<FeedEvent | "timeout"> {
  for (;;) {
    const frame = await next(timeoutMs);
    if (frame === "timeout") return frame;
    if (frame.data) {
      const event = JSON.parse(frame.data) as FeedEvent;
      expect(frame.id).toBe(event.cursor);
      return event;
    }
  }
}

describeDb("the job stream on Postgres, LISTEN and Better Auth", () => {
  let database: TestDatabase;
  let db: Database;
  let hub: JobHub;
  let cookie: string;
  const auth = () => createAuth(AUTH, db.db);

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    db = createDatabase(database.url, 6);
    await seedRepo(db.db, RepoFullName.parse("acme/web"));
    hub = createHub(database.url);
    ({ cookie } = await signIn(auth(), OCTOCAT));
  });
  afterAll(async () => {
    await hub?.close();
    await db?.end();
    await database?.drop();
  });

  const deps = (over: Partial<StreamDeps> = {}): StreamDeps => ({
    isOwner: async (headers) => (await auth().enforceOwner(headers)).kind === "owner",
    exists: async (job) => (await db.db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.id, job))).length > 0,
    read: (job, after) => readJobFeed(db.db, job, after),
    hub,
    ...over,
  });

  function open(c: Started<Claimed>, { headers = {}, after, ...over }: { headers?: Record<string, string>; after?: string; timing?: FeedTiming } & Partial<StreamDeps> = {}) {
    const abort = new AbortController();
    const url = `http://factory.test/api/jobs/${encodeURIComponent(c.job)}/stream${after ? `?after=${after}` : ""}`;
    const response = streamJob(new Request(url, { headers: { cookie, ...headers }, signal: abort.signal }), encodeURIComponent(c.job), deps(over));
    return { response, abort };
  }

  const claim = () => claimJob(db.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" }, NO_LIMIT).then(started);
  const append = (c: Started<Claimed>, from: number, to: number) =>
    db.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, Array.from({ length: to - from + 1 }, (_, i) => notice(from + i))));

  async function drain(next: ReturnType<typeof frames>, n: number) {
    const got: FeedEvent[] = [];
    while (got.length < n) {
      const event = await nextEvent(next);
      if (event === "timeout") throw new Error(`only ${got.length} of ${n} events arrived`);
      got.push(event);
    }
    return got;
  }

  test("a reconnect with Last-Event-ID resumes right after it: every event once, in order, none skipped", async () => {
    const c = await claim();
    await append(c, 1, 27);
    const first = open(c);
    const next1 = frames(await first.response);
    expect(await next1()).toEqual({ retry: 2_000 });
    const before = await drain(next1, 10);
    first.abort.abort();

    await append(c, 28, 37);
    const second = open(c, { headers: { "last-event-id": before.at(-1)!.cursor }, after: formatCursor(JOB_START) });
    const after = await drain(frames(await second.response), 30);
    second.abort.abort();

    const all = (await readJobFeed(db.db, c.job)).events.map((e) => e.cursor);
    expect(all).toHaveLength(40);
    expect([...before, ...after].map((e) => e.cursor)).toEqual(all);
  });

  test("a notify wakes the stream within 100 ms of the commit", async () => {
    const c = await claim();
    const { response, abort } = open(c);
    const next = frames(await response);
    await drain(next, 3);
    const committed = Date.now();
    await append(c, 1, 1);
    const event = await nextEvent(next);
    const ms = Date.now() - committed;
    abort.abort();
    expect(event).toMatchObject({ stream: "turn", streamVersion: 1 });
    expect(ms).toBeLessThan(100);
  });

  test("with no notify at all, the poll still delivers the event", async () => {
    const c = await claim();
    const { response, abort } = open(c, { hub: { onJob: () => () => {} }, timing: { ...FEED_TIMING, pollMs: 300 } });
    const next = frames(await response);
    await drain(next, 3);
    await append(c, 1, 1);
    expect(await nextEvent(next, 2_000)).toMatchObject({ stream: "turn", streamVersion: 1 });
    abort.abort();
  });

  test("a notify whose read comes back empty, because an older transaction is still open, reads again and delivers within 1 s of that transaction ending", async () => {
    const c = await claim();
    const { response, abort } = open(c);
    const next = frames(await response);
    await drain(next, 3);

    const older = new pg.Client({ connectionString: database.url });
    await older.connect();
    try {
      await older.query("begin");
      await older.query("select pg_current_xact_id()");
      await append(c, 1, 1);
      expect(await nextEvent(next, 200), "held back while the older transaction may still commit an earlier event").toBe("timeout");
      await older.query("commit");
      const ended = Date.now();
      const event = await nextEvent(next, 4_000);
      expect(event).toMatchObject({ stream: "turn", streamVersion: 1 });
      expect(Date.now() - ended).toBeLessThan(1_000);
    } finally {
      await older.end();
      abort.abort();
    }
  });

  test("a job whose first events an older open transaction still hides opens with an empty timeline, and the stream delivers them once it ends", async () => {
    const older = new pg.Client({ connectionString: database.url });
    await older.connect();
    try {
      await older.query("begin");
      await older.query("select pg_current_xact_id()");
      const c = await claim();
      const view = await loadJobView(db.db, c.job);
      expect(view).toMatchObject({ title: "Create hello.txt", repo: "acme/web", events: 0, cursor: formatCursor(JOB_START) });
      const { response, abort } = open(c, { after: view!.cursor });
      const next = frames(await response);
      expect(await nextEvent(next, 200)).toBe("timeout");
      await older.query("commit");
      const ended = Date.now();
      expect((await drain(next, 3)).map((e) => e.event.type)).toEqual(["job.claimed", "attempt.started", "turn.requested"]);
      expect(Date.now() - ended).toBeLessThan(1_000);
      abort.abort();
    } finally {
      await older.end();
    }
    expect(await loadJobView(db.db, jobId("dashboard", randomUUID()))).toBeNull();
  });

  test("a long job's page loads only the newest rows, and older ones load page by page through the cursor the page has", async () => {
    const c = await claim();
    await append(c, 1, 450);
    const view = (await loadJobView(db.db, c.job))!;
    expect(view.items).toHaveLength(TIMELINE_WINDOW);
    expect(view.hasOlder).toBe(true);
    expect(view.events).toBe(453);

    await append(c, 451, 460);
    const all = [view];
    let rows = view;
    while (rows.hasOlder) {
      const page = await loadOlderRows(db.db, c.job, parseCursor(rows.items[0]!.key)!, parseCursor(view.cursor)!);
      rows = { ...rows, items: page.items, hasOlder: page.hasOlder };
      all.unshift(rows);
    }
    const keys = all.flatMap((v) => v.items.map((item) => item.key));
    const whole = await readJobFeed(db.db, c.job, JOB_START, 10_000);
    const rowEvents = whole.events.filter((e) => e.event.type !== "attempt.started" && !isAfter(parseCursor(e.cursor)!, parseCursor(view.cursor)!));
    expect(keys).toEqual(rowEvents.map((e) => e.cursor));
  });

  test("a job of several feed pages, whose tools finish after their rows leave the window, sends no deferred updates, and older pages still show every finish", async () => {
    const c = await claim();
    const started = (seq: number, n: number): ParsedLine => ({ kind: "event", seq, event: { type: "tool.started", payload: { call_id: `t${n}`, title: `Run t${n}`, kind: "execute", input: "" } } });
    const finished = (seq: number, n: number): ParsedLine => ({ kind: "event", seq, event: { type: "tool.finished", payload: { call_id: `t${n}`, status: "completed", output: `t${n} ok`, diffs: [] } } });
    const inFlight = 200;
    const lines = [
      ...Array.from({ length: 300 }, (_, i) => started(i + 1, i + 1)),
      ...Array.from({ length: 150 }, (_, i) => notice(301 + i)),
      ...Array.from({ length: 300 }, (_, i) => i + 1)
        .filter((n) => n !== inFlight)
        .map((n, i) => finished(451 + i, n)),
    ];
    await db.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, lines));

    let view = (await loadJobView(db.db, c.job))!;
    expect(view.events).toBeGreaterThan(FEED_PAGE);
    expect(view.items).toHaveLength(TIMELINE_WINDOW);
    expect(view.unloadedUpdates, "every Show earlier folds through this cursor or a later one, so updates at or before it are dead weight").toEqual([]);

    const firstPage = await loadOlderRows(db.db, c.job, parseCursor(view.items[0]!.key)!, parseCursor(view.cursor)!);
    expect(firstPage.items.some((item) => item.kind === "tool" && item.callId === `t${inFlight}`)).toBe(true);
    await db.db.transaction((tx) => appendTurnLines(tx, { job: c.job, turn: c.turn }, [finished(750, inFlight)]));
    view = foldFeed(view, (await readJobFeed(db.db, c.job, parseCursor(view.cursor)!)).events);
    view = withOlder(view, firstPage);
    while (view.hasOlder) view = withOlder(view, await loadOlderRows(db.db, c.job, parseCursor(view.items[0]!.key)!, parseCursor(view.cursor)!));

    const whole = foldFeed(EMPTY_VIEW, (await readJobFeed(db.db, c.job, JOB_START, 10_000)).events);
    expect(view.items).toEqual(whole.items);
    expect(view.items.filter((item) => item.kind === "tool" && item.status === "completed")).toHaveLength(300);
    expect(view.unloadedUpdates).toEqual([]);
  });

  test("the hub reconnects after its LISTEN connection dies and wakes every reader, which is their catch-up", async () => {
    const c = await claim();
    const own = createHub(database.url, { reconnectMs: 100 });
    await Bun.sleep(100);
    try {
      let wakes = 0;
      own.onJob(c.job, () => wakes++);
      const killed = await db.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where query = 'listen events' and datname = current_database() order by backend_start desc limit 1",
      );
      expect(killed.rowCount).toBe(1);
      const before = wakes;
      await Bun.sleep(600);
      expect(wakes, "the reconnect itself wakes the reader").toBeGreaterThan(before);
      const woken = wakes;
      await append(c, 1, 1);
      await Bun.sleep(100);
      expect(wakes, "and notifies reach it again").toBeGreaterThan(woken);
    } finally {
      await own.close();
    }
  });

  test("onAny fires for any job's notify and after a reconnect", async () => {
    const [a, b] = [await claim(), await claim()];
    const own = createHub(database.url, { reconnectMs: 100 });
    await Bun.sleep(100);
    try {
      let wakes = 0;
      const stop = own.onAny(() => wakes++);
      await append(a, 1, 1);
      await Bun.sleep(100);
      expect(wakes, "a notify for one job").toBeGreaterThan(0);
      const afterA = wakes;
      await append(b, 1, 1);
      await Bun.sleep(100);
      expect(wakes, "and for another").toBeGreaterThan(afterA);

      const killed = await db.pool.query(
        "select pg_terminate_backend(pid) from pg_stat_activity where query = 'listen events' and datname = current_database() order by backend_start desc limit 1",
      );
      expect(killed.rowCount).toBe(1);
      const beforeReconnect = wakes;
      await Bun.sleep(600);
      expect(wakes, "the reconnect itself wakes onAny readers").toBeGreaterThan(beforeReconnect);

      stop();
      const stopped = wakes;
      await append(a, 2, 2);
      await Bun.sleep(100);
      expect(wakes, "an unsubscribed reader is not woken").toBe(stopped);
    } finally {
      await own.close();
    }
  });

  describe("the gate", () => {
    test("no session gets a 401 and no stream", async () => {
      const c = await claim();
      const response = await streamJob(new Request(`http://factory.test/api/jobs/x/stream`), encodeURIComponent(c.job), deps());
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type") ?? "").not.toContain("event-stream");
    });

    test("a session the owner check now refuses gets a 401", async () => {
      const c = await claim();
      const ownerChanged = deps({ isOwner: async (headers) => (await createAuth({ ...AUTH, ownerLogin: "hubot" }, db.db).enforceOwner(headers)).kind === "owner" });
      const { cookie: own } = await signIn(auth(), OCTOCAT);
      const response = await streamJob(new Request(`http://factory.test/api/jobs/x/stream`, { headers: { cookie: own } }), c.job, ownerChanged);
      expect(response.status).toBe(401);
      ({ cookie } = await signIn(auth(), OCTOCAT));
    });

    async function closes(next: ReturnType<typeof frames>, withinMs: number): Promise<number> {
      const started = Date.now();
      for (;;) {
        try {
          if ((await next(withinMs)) === "timeout") return Infinity;
        } catch {
          return Date.now() - started;
        }
      }
    }

    test("an open stream closes within the owner check interval after its session is deleted", async () => {
      const c = await claim();
      const { cookie: own } = await signIn(auth(), OCTOCAT);
      const { response, abort } = open(c, { headers: { cookie: own }, timing: { ...FEED_TIMING, ownerCheckMs: 200 } });
      const next = frames(await response);
      await drain(next, 3);
      expect(await nextEvent(next, 300), "still open while the session lives").toBe("timeout");
      try {
        await db.db.delete(schema.sessions);
        expect(await closes(next, 1_000)).toBeLessThan(400);
        const again = await streamJob(new Request(`http://factory.test/api/jobs/x/stream`, { headers: { cookie: own } }), c.job, deps());
        expect(again.status, "and its reconnect gets a 401").toBe(401);
      } finally {
        abort.abort();
        ({ cookie } = await signIn(auth(), OCTOCAT));
      }
    });

    test("an open stream closes within the owner check interval after the owner config changes", async () => {
      const c = await claim();
      let ownerLogin = "octocat";
      const { response, abort } = open(c, {
        isOwner: async (headers) => (await createAuth({ ...AUTH, ownerLogin }, db.db).enforceOwner(headers)).kind === "owner",
        timing: { ...FEED_TIMING, ownerCheckMs: 200 },
      });
      const next = frames(await response);
      await drain(next, 3);
      expect(await nextEvent(next, 300), "still open while the owner is octocat").toBe("timeout");
      try {
        ownerLogin = "hubot";
        expect(await closes(next, 1_000)).toBeLessThan(400);
      } finally {
        abort.abort();
        ({ cookie } = await signIn(auth(), OCTOCAT));
      }
    });

    test("the owner gets the stream; a malformed cursor gets a 400 and a malformed job a 404", async () => {
      const c = await claim();
      const ok = open(c);
      expect([(await ok.response).status, (await ok.response).headers.get("content-type")]).toEqual([200, "text/event-stream; charset=utf-8"]);
      ok.abort.abort();
      expect((await open(c, { headers: { "last-event-id": "12" } }).response).status).toBe(400);
      expect((await open(c, { after: "1-2-3" }).response).status).toBe(400);
      const job = await streamJob(new Request("http://factory.test/api/jobs/nope/stream", { headers: { cookie } }), "nope", deps());
      expect(job.status).toBe(404);
    });

    test("a well-formed id of a job that does not exist gets a 404, not a stream that polls forever", async () => {
      const id = jobId("dashboard", randomUUID());
      const response = await streamJob(new Request(`http://factory.test/api/jobs/${id}/stream`, { headers: { cookie } }), encodeURIComponent(id), deps());
      expect(response.status).toBe(404);
    });
  });
});
