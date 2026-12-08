import { actorOf, AttemptNumber, DEFAULT_SETTINGS, jobIdOf, linearActor, type NoteStage, RepoFullName, type RunStatus, type SourceNote, type Stage, type TaskStarter } from "@factory/core";
import { createDatabase, type Database, linkIdentity, readStream, schema, seedRepo } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeLinear, type FakeLinearUser, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { SourceEvent } from "../events";
import { ingest, type IngestDeps } from "../ingest";
import { linearIssues } from "./adapter";
import { linearClient } from "./client";
import { linearCommentId } from "./comment-id";
import { linearLink } from "./link";
import { verifyLinearDelivery } from "./wire";

const SECRET = "linear-test-secret";
const web = RepoFullName.parse("acme/web");
const api = RepoFullName.parse("acme/api");
const archived = RepoFullName.parse("acme/archived");

function recordingTasks(): TaskStarter {
  return { start: async (_task, _args, key) => ({ runId: `trn-${key}` }), status: async (): Promise<RunStatus> => "running", cancel: async () => "canceled" as const };
}

describeDb("ingest a Linear issue", () => {
  let database: TestDatabase;
  let pg: Database;
  const linear = new FakeLinear();
  const alice = linear.addUser("Alice Member");
  const guest = linear.addUser("Gus Guest", { guest: true });
  const gone = linear.addUser("Dana Departed", { active: false });
  const owner = linear.addUser("Octo Cat");

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 4);
    await seedRepo(pg.db, web);
    await seedRepo(pg.db, api);
    await pg.db.insert(schema.repos).values({ fullName: archived, enabled: false });
    await pg.db.insert(schema.users).values({ id: "owner1", name: "Octo Cat", email: "octocat@example.test", githubLogin: "octocat" });
    await pg.db.insert(schema.accounts).values({ id: "acc1", userId: "owner1", providerId: "github", accountId: "583231" });
    await pg.db.insert(schema.ownerBinding).values({ githubId: "583231", githubLogin: "octocat" });
    await linkIdentity(pg.db, "owner1", { provider: "linear", externalId: owner.id, workspaceId: linear.organization.id, displayName: owner.name });
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const deps = (defaultRepo: RepoFullName | null = web, organizationId = linear.organization.id): IngestDeps => ({
    db: pg.db,
    tasks: async () => recordingTasks(),
    settings: { ...DEFAULT_SETTINGS, maxRunning: 1_000 },
    links: { linear: linearLink(linearClient(linear.apiKey, { fetch: linear.fetch }), pg.db, { defaultRepo, organizationId }) },
  });

  function delivered(payload: Record<string, unknown>): SourceEvent {
    const { headers, body } = linear.sign(payload, crypto.randomUUID(), SECRET);
    const verdict = verifyLinearDelivery(headers, body, SECRET, new Date());
    if (verdict.kind !== "ok") throw new Error(verdict.why);
    return linearIssues.parse(verdict.delivery);
  }

  const labeledBy = (by: FakeLinearUser, over: Parameters<FakeLinear["seedIssue"]>[0] = {}) => {
    const issue = linear.seedIssue(over);
    return { issue, event: delivered(linear.issueDelivery(issue.id, "update", by, linear.label(issue.id, "factory", by).updatedFrom)) };
  };
  const jobOf = async (issue: string) => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIdOf({ source: "linear", issue }))))[0];
  const claimedBy = async (issue: string) =>
    (await pg.db.select({ by: schema.events.source }).from(schema.events).where(and(eq(schema.events.job, jobIdOf({ source: "linear", issue })), eq(schema.events.type, "job.claimed")))).map((e) => e.by);
  const commentsOn = (issue: string) => linear.commentsOn(issue).map((c) => c.body);

  test("an unlinked workspace member files a job in the repo the Repository label names, acting as a Linear actor", async () => {
    const { issue, event } = labeledBy(alice, { title: "Fix login", description: "It loops.", repo: "api" });
    expect(await ingest(deps(), event)).toEqual({ kind: "claimed", job: jobIdOf({ source: "linear", issue: issue.id }) });
    expect(await jobOf(issue.id)).toMatchObject({ repo: api, task: "Fix login\n\nIt loops." });
    expect(await claimedBy(issue.id)).toEqual([linearActor(alice.id, alice.name)]);
  });

  test("a linked Linear account files as the factory user it is linked to", async () => {
    const { issue, event } = labeledBy(owner, { repo: "acme/web" });
    expect(await ingest(deps(), event)).toMatchObject({ kind: "claimed" });
    expect(await jobOf(issue.id)).toMatchObject({ repo: web });
    expect(await claimedBy(issue.id)).toEqual([actorOf("owner1")]);
  });

  test("with no Repository label the issue runs in the default repo", async () => {
    const { issue, event } = labeledBy(alice);
    expect(await ingest(deps(web), event)).toMatchObject({ kind: "claimed" });
    expect(await jobOf(issue.id)).toMatchObject({ repo: web });
  });

  test("no label and no default repo, or a label that names no registered repo, is refused with one comment that edits on a repeat", async () => {
    const { issue, event } = labeledBy(alice);
    expect(await ingest(deps(null), event)).toMatchObject({ kind: "refused", reason: "no_repo" });
    expect(await ingest(deps(null), event)).toMatchObject({ kind: "refused", reason: "no_repo" });
    expect(commentsOn(issue.id)).toEqual([expect.stringContaining("could not tell which repository this issue belongs to")]);
    expect(linear.writes().map((w) => w.operation), "the repeat edits the refusal under the same id").toEqual(expect.arrayContaining(["CommentCreate", "CommentUpdate"]));
    const unknown = labeledBy(alice, { repo: "acme/nowhere" });
    expect(await ingest(deps(web), unknown.event), "a label never falls back to the default repo").toMatchObject({ kind: "refused", reason: "no_repo" });
    expect(await jobOf(issue.id)).toBeUndefined();
  });

  test("a label naming a disabled repo is refused as unavailable", async () => {
    const { event } = labeledBy(alice, { repo: "archived" });
    expect(await ingest(deps(), event)).toMatchObject({ kind: "refused", reason: "repo_unavailable" });
  });

  test("a guest, a deactivated user and an app cannot file; the refusal says so in Linear's words", async () => {
    const byGuest = labeledBy(guest);
    expect(await ingest(deps(), byGuest.event)).toMatchObject({ kind: "refused", reason: "not_permitted" });
    expect(commentsOn(byGuest.issue.id)).toEqual([expect.stringContaining("may not file jobs with the factory. Guests and apps cannot")]);
    expect(await ingest(deps(), labeledBy(gone).event)).toMatchObject({ kind: "refused", reason: "not_permitted" });
  });

  test("a delivery for a label that was removed again by the time it is read files nothing", async () => {
    const { issue, event } = labeledBy(alice);
    linear.unlabel(issue.id, "factory", alice);
    expect(await ingest(deps(), event)).toEqual({ kind: "dropped", why: "withdrawn" });
    const started = labeledBy(alice);
    linear.move(started.issue.id, "In Progress", alice);
    expect(await ingest(deps(), started.event), "a started issue is no longer fileable").toEqual({ kind: "dropped", why: "withdrawn" });
  });

  test("out of order: a removal delivered after the label came back does not stop the job, and a stop that arrives before its file is dropped", async () => {
    const { issue, event } = labeledBy(alice);
    const early = delivered(linear.issueDelivery(issue.id, "update", alice, linear.unlabel(issue.id, "factory", alice).updatedFrom));
    expect(await ingest(deps(), early), "no job yet").toEqual({ kind: "dropped", why: "no_job" });
    linear.label(issue.id, "factory", alice);
    expect(await ingest(deps(), event)).toMatchObject({ kind: "claimed" });
    const removed = delivered(linear.issueDelivery(issue.id, "update", alice, linear.unlabel(issue.id, "factory", alice).updatedFrom));
    linear.label(issue.id, "factory", alice);
    expect(await ingest(deps(), removed)).toEqual({ kind: "dropped", why: "still_filed" });
    const stream = await readStream(pg.db, `job:${jobIdOf({ source: "linear", issue: issue.id })}`);
    expect(stream.filter((e) => e.type === "control.requested")).toEqual([]);
  });

  test("canceling the issue stops the job as the person who canceled it, with no permission check", async () => {
    const { issue, event } = labeledBy(alice);
    await ingest(deps(), event);
    const canceled = delivered(linear.issueDelivery(issue.id, "update", guest, linear.move(issue.id, "Canceled", guest).updatedFrom));
    expect(await ingest(deps(), canceled)).toMatchObject({ kind: "intent", state: { ok: true } });
    const requested = (await readStream(pg.db, `job:${jobIdOf({ source: "linear", issue: issue.id })}`)).filter((e) => e.type === "control.requested");
    expect(requested.map((e) => e.payload)).toEqual([expect.objectContaining({ kind: "stop", reason: "source", by: linearActor(guest.id, guest.name) })]);
  });

  test("a deleted issue reads as closed and unfiled", async () => {
    const link = deps().links.linear!;
    const issue = linear.seedIssue({ labels: ["factory"] });
    linear.issue(issue.id).deleted = true;
    expect(await link.current({ source: "linear", issue: issue.id })).toMatchObject({ open: false, filed: false, fileable: false });
  });

  test("a delivery files as the person the history shows added the label, not whoever made the change that was delivered", async () => {
    const issue = linear.seedIssue({ state: "Backlog" });
    linear.label(issue.id, "factory", alice);
    const moved = delivered(linear.issueDelivery(issue.id, "update", guest, linear.move(issue.id, "Todo", guest).updatedFrom));
    expect(moved).toMatchObject({ kind: "file", by: { id: guest.id } });
    expect(await ingest(deps(), moved)).toMatchObject({ kind: "claimed" });
    expect(await claimedBy(issue.id)).toEqual([linearActor(alice.id, alice.name)]);
  });

  test("when the history runs past one page the labeler is unknown, so an older label on the first page is not taken for it", async () => {
    const issue = linear.seedIssue();
    linear.label(issue.id, "factory", guest);
    for (let i = 0; i < 100; i++) linear.move(issue.id, i % 2 ? "Todo" : "Backlog", guest);
    linear.unlabel(issue.id, "factory", alice);
    const event = delivered(linear.issueDelivery(issue.id, "update", alice, linear.label(issue.id, "factory", alice).updatedFrom));
    expect(await ingest(deps(), event)).toMatchObject({ kind: "claimed" });
    expect(await claimedBy(issue.id)).toEqual([linearActor(alice.id, alice.name)]);
  });

  test("with a key from another workspace a stop is not applied: the issue reads as gone only to that key", async () => {
    const { issue, event } = labeledBy(alice);
    await ingest(deps(), event);
    linear.issue(issue.id).deleted = true;
    const removed = delivered(linear.issueDelivery(issue.id, "remove", alice));
    await expect(ingest(deps(web, crypto.randomUUID()), removed)).rejects.toMatchObject({ kind: "auth" });
    expect((await readStream(pg.db, `job:${jobIdOf({ source: "linear", issue: issue.id })}`)).filter((e) => e.type === "control.requested")).toEqual([]);
  });

  test("a create whose comment exists already edits it whatever Linear's error says, and leaves a comment a person deleted deleted", async () => {
    const link = deps().links.linear!;
    const issue = linear.seedIssue();
    const ref = { source: "linear", issue: issue.id } as const;
    await link.post(ref, "m2", "first");
    linear.comments.get(linearCommentId("m2"))!.archivedAt = new Date().toISOString();
    expect(await link.post(ref, "m2", "second")).toEqual({ commentId: linearCommentId("m2"), action: "edited" });
    expect(linear.writesTo(linearCommentId("m2")).map((w) => w.operation)).toEqual(["CommentCreate", "CommentCreate"]);
    linear.scripted.set("CommentCreate", [{ status: 200, body: { errors: [{ message: "Argument Validation Error" }] } }]);
    await expect(link.post(ref, "m3", "third"), "a refused create with no comment behind it still fails").rejects.toMatchObject({ kind: "refused" });
  });

  test("post creates the comment under the marker's id, and a replay edits it instead of posting again", async () => {
    const link = deps().links.linear!;
    const issue = linear.seedIssue();
    const ref = { source: "linear", issue: issue.id } as const;
    expect(await link.post(ref, "m1", "first")).toEqual({ commentId: linearCommentId("m1"), action: "created" });
    expect(await link.post(ref, "m1", "second")).toEqual({ commentId: linearCommentId("m1"), action: "edited" });
    expect(commentsOn(issue.id)).toEqual(["second"]);
  });

  describe("notes move the issue", () => {
    const stageOf = (note: SourceNote): Stage => (note.kind === "failed" ? "failed" : note.kind === "stage" && note.stage !== "running" ? note.stage : "implementing");
    const noteOn = (issue: string, note: SourceNote, stage = stageOf(note)) =>
      deps().links.linear!.note({ source: "linear", issue }, `note:${issue}:${note.kind}`, note, { jobUrl: "https://factory.test/jobs/1", since: null, stage });
    const updates = (issue: string) => linear.calls.filter((c) => c.operation === "IssueUpdate" && c.variables.id === issue);
    const stage = (stage: NoteStage, attempt = 1, pr: { number: number; url: string } | null = null): SourceNote => ({ kind: "stage", attempt: AttemptNumber.parse(attempt), stage, pr });

    test("the claim moves the issue to In Progress once, however often the note replays", async () => {
      const issue = linear.seedIssue({ labels: ["factory"] });
      await noteOn(issue.id, { kind: "claimed" });
      await noteOn(issue.id, { kind: "claimed" });
      expect(linear.stateOf(issue.id).name).toBe("In Progress");
      expect(updates(issue.id)).toHaveLength(1);
      expect(commentsOn(issue.id)).toEqual([expect.stringContaining("is working on this issue")]);
    });

    test("a failure moves the issue back to Todo and adds factory-failed, keeping the factory label", async () => {
      linear.labelNamed("factory-failed");
      const issue = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
      await noteOn(issue.id, { kind: "failed", stageEventId: "e1", text: "a turn failed: the agent failed" });
      await noteOn(issue.id, { kind: "failed", stageEventId: "e1", text: "a turn failed: the agent failed" });
      expect(linear.stateOf(issue.id).name).toBe("Todo");
      expect(linear.labelNamesOf(issue.id).sort()).toEqual(["factory", "factory-failed"]);
      expect(updates(issue.id)).toHaveLength(1);
      expect(commentsOn(issue.id)).toEqual([expect.stringContaining("The issue is in Todo with the `factory-failed` label. The owner can retry the job from the dashboard at https://factory.test/jobs/1.")]);
    });

    test("a failure note names the label only when the issue carries it: a workspace whose factory-failed label is archived gets none", async () => {
      linear.labelNamed("factory-failed").archivedAt = new Date().toISOString();
      const issue = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
      await noteOn(issue.id, { kind: "failed", stageEventId: "e3", text: "the job failed" });
      expect(linear.labelNamesOf(issue.id)).toEqual(["factory"]);
      expect(commentsOn(issue.id)).toEqual([expect.stringContaining("The issue is in Todo. The owner can retry")]);
      linear.labelNamed("factory-failed").archivedAt = null;
    });

    test("a late note never moves the issue back from where the job has since gone", async () => {
      const issue = linear.seedIssue({ labels: ["factory"], state: "In Review" });
      await noteOn(issue.id, { kind: "claimed" }, "pr");
      await noteOn(issue.id, stage("running", 2), "merged");
      expect(linear.stateOf(issue.id).name).toBe("In Review");
      const retried = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
      await noteOn(retried.id, { kind: "failed", stageEventId: "e4", text: "the job failed" }, "implementing");
      expect(linear.stateOf(retried.id).name).toBe("In Progress");
      expect(linear.labelNamesOf(retried.id)).toEqual(["factory"]);
      expect(commentsOn(retried.id)).toEqual([expect.not.stringContaining("The issue is in")]);
      expect([...updates(issue.id), ...updates(retried.id)]).toEqual([]);
    });

    test("a new attempt moves the issue to In Progress, removes factory-failed and says which attempt it is", async () => {
      const issue = linear.seedIssue({ labels: ["factory", "factory-failed"] });
      await noteOn(issue.id, stage("running", 2));
      expect(linear.stateOf(issue.id).name).toBe("In Progress");
      expect(linear.labelNamesOf(issue.id)).toEqual(["factory"]);
      expect(commentsOn(issue.id)).toEqual([expect.stringContaining("working on this issue again (attempt 2)")]);
      const first = linear.seedIssue({ labels: ["factory"] });
      expect(await noteOn(first.id, stage("running")), "the claim note already said it for attempt 1").toBeNull();
    });

    test("a pull request moves the issue to In Review with a comment linking it; merged moves it to Done", async () => {
      const issue = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
      await noteOn(issue.id, stage("pr", 1, { number: 7, url: "https://github.com/acme/web/pull/7" }));
      expect(linear.stateOf(issue.id).name).toBe("In Review");
      expect(commentsOn(issue.id)).toEqual([expect.stringContaining("opened a pull request for this issue: https://github.com/acme/web/pull/7")]);
      await noteOn(issue.id, stage("merged"));
      expect(linear.stateOf(issue.id).name).toBe("Done");
    });

    test("a team with no review state keeps the issue where it is when the PR opens", async () => {
      const team = linear.addTeam("OPS", [["Todo", "unstarted"], ["Doing", "started"], ["Shipped", "completed"]]);
      const issue = linear.seedIssue({ labels: ["factory"], teamId: team.id, state: "Doing" });
      await noteOn(issue.id, stage("pr", 1, { number: 8, url: "https://github.com/acme/web/pull/8" }));
      expect(linear.stateOf(issue.id).name).toBe("Doing");
      await noteOn(issue.id, stage("merged"));
      expect(linear.stateOf(issue.id).name).toBe("Shipped");
    });

    test("a canceled issue is not moved back by a failure", async () => {
      const issue = linear.seedIssue({ labels: ["factory"], state: "Canceled" });
      await noteOn(issue.id, { kind: "failed", stageEventId: "e2", text: "the job failed" });
      expect(linear.stateOf(issue.id).name).toBe("Canceled");
      expect(updates(issue.id)).toEqual([]);
      expect(commentsOn(issue.id), "the note claims no move it did not make").toEqual([expect.not.stringContaining("Todo")]);
    });

    test("a note whose state move failed after its comment converges on the replay: the comment is edited and the move applied", async () => {
      const issue = linear.seedIssue({ labels: ["factory"] });
      const down = { status: 503, body: {} };
      linear.scripted.set("IssueUpdate", [down, down, down]);
      await expect(noteOn(issue.id, { kind: "claimed" })).rejects.toMatchObject({ kind: "outage" });
      expect(linear.stateOf(issue.id).name).toBe("Todo");
      expect(await noteOn(issue.id, { kind: "claimed" })).toMatchObject({ action: "edited" });
      expect(linear.stateOf(issue.id).name).toBe("In Progress");
      expect(commentsOn(issue.id)).toHaveLength(1);
    });
  });
});
