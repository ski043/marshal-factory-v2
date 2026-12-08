import { FakeLinear } from "@factory/testing";
import { describe, expect, test } from "bun:test";
import { linearIssues } from "./adapter";
import { isFactoryCommentId, linearCommentId } from "./comment-id";
import { LINEAR_MAX_SKEW_MS, verifyLinearDelivery } from "./wire";

const SECRET = "linear-secret";
const NOW = new Date("2026-12-08T12:00:00.000Z");

function world() {
  const linear = new FakeLinear();
  linear.now = () => NOW;
  const alice = linear.addUser("Alice Example");
  const parse = (payload: Record<string, unknown>) => {
    const { headers, body } = linear.sign(payload, "delivery-1", SECRET);
    const verdict = verifyLinearDelivery(headers, body, SECRET, NOW);
    if (verdict.kind !== "ok") throw new Error(`refused: ${verdict.why}`);
    return linearIssues.parse(verdict.delivery);
  };
  return { linear, alice, parse };
}

describe("verifyLinearDelivery", () => {
  const { linear, alice } = world();
  const issue = linear.seedIssue({ labels: ["factory"] });
  const payload = linear.issueDelivery(issue.id, "create", alice);

  test("a delivery signed with the secret, sent within a minute, is accepted with its delivery id", () => {
    const { headers, body } = linear.sign(payload, "d-ok", SECRET);
    expect(verifyLinearDelivery(headers, body, SECRET, NOW)).toMatchObject({ kind: "ok", delivery: { id: "d-ok", payload: { type: "Issue", action: "create" } } });
  });

  test("a wrong signature, a changed body or a missing signature is refused with 401", () => {
    const signed = linear.sign(payload, "d-bad", "another-secret");
    expect(verifyLinearDelivery(signed.headers, signed.body, SECRET, NOW)).toMatchObject({ kind: "refused", status: 401, why: "bad_signature" });
    const good = linear.sign(payload, "d-bad", SECRET);
    const tampered = new TextEncoder().encode(new TextDecoder().decode(good.body).replace("create", "remove"));
    expect(verifyLinearDelivery(good.headers, tampered, SECRET, NOW)).toMatchObject({ status: 401, why: "bad_signature" });
    good.headers.delete("linear-signature");
    expect(verifyLinearDelivery(good.headers, good.body, SECRET, NOW)).toMatchObject({ status: 401, why: "bad_signature" });
  });

  test("a delivery whose signed timestamp is more than a minute away is refused as stale", () => {
    const { headers, body } = linear.sign({ ...payload, webhookTimestamp: NOW.getTime() - LINEAR_MAX_SKEW_MS - 1 }, "d-stale", SECRET);
    expect(verifyLinearDelivery(headers, body, SECRET, NOW)).toMatchObject({ kind: "refused", status: 401, why: "stale" });
  });

  test("a delivery with no Linear-Delivery id is refused", () => {
    const { headers, body } = linear.sign(payload, "d", SECRET);
    headers.delete("linear-delivery");
    expect(verifyLinearDelivery(headers, body, SECRET, NOW)).toMatchObject({ kind: "refused", status: 400, why: "no_delivery_id" });
  });
});

describe("linearIssues.parse", () => {
  test("the factory label added to an unstarted issue files it, as the person who added it, with no repo yet", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ title: "Fix the login", description: "It loops." });
    const { updatedFrom } = linear.label(issue.id, "factory", alice);
    expect(parse(linear.issueDelivery(issue.id, "update", alice, updatedFrom))).toEqual({
      kind: "file",
      ref: { source: "linear", issue: issue.id },
      repo: null,
      task: "Fix the login\n\nIt loops.",
      by: { source: "linear", id: alice.id, name: "Alice Example" },
    });
  });

  test("an issue created with the label files; the label on a started issue, or an edit of a filed issue, does not", () => {
    const { linear, alice, parse } = world();
    const created = linear.seedIssue({ labels: ["factory"] });
    expect(parse(linear.issueDelivery(created.id, "create", alice))).toMatchObject({ kind: "file" });
    const started = linear.seedIssue({ state: "In Progress" });
    expect(parse(linear.issueDelivery(started.id, "update", alice, linear.label(started.id, "factory", alice).updatedFrom))).toEqual({ kind: "ignore", why: "other_label" });
    expect(parse(linear.issueDelivery(created.id, "update", alice, { title: "Old title" })), "a title edit").toEqual({ kind: "ignore", why: "other_label" });
  });

  test("an issue moved back to an unstarted state while labeled files again", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory"], state: "Backlog" });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.move(issue.id, "Todo", alice).updatedFrom))).toMatchObject({ kind: "file" });
  });

  test("a label change that leaves the issue without the factory label reads as a stop, since the payload names only the labels now", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory", "bug"] });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.unlabel(issue.id, "factory", alice).updatedFrom))).toEqual({
      kind: "stop",
      ref: { source: "linear", issue: issue.id },
      why: "unlabeled",
      by: { source: "linear", id: alice.id, name: "Alice Example" },
    });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.unlabel(issue.id, "bug", alice).updatedFrom))).toMatchObject({ kind: "stop", why: "unlabeled" });
  });

  test("canceling, completing or deleting the issue stops the job", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.move(issue.id, "Canceled", alice).updatedFrom))).toMatchObject({ kind: "stop", why: "closed" });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.move(issue.id, "Done", alice).updatedFrom))).toMatchObject({ kind: "stop", why: "closed" });
    expect(parse(linear.issueDelivery(issue.id, "remove", alice))).toMatchObject({ kind: "stop", why: "closed" });
  });

  test("an app files nothing; a stop by an app stops as the factory", () => {
    const { linear, parse } = world();
    const bot = linear.addUser("Zapier", { app: true });
    const issue = linear.seedIssue();
    expect(parse(linear.issueDelivery(issue.id, "update", bot, linear.label(issue.id, "factory", bot).updatedFrom))).toEqual({ kind: "ignore", why: "bot" });
    expect(parse(linear.issueDelivery(issue.id, "update", bot, linear.unlabel(issue.id, "factory", bot).updatedFrom))).toMatchObject({ kind: "stop", by: null });
  });

  test("a person's comment answers; the factory's own comment and an app's comment do not, even when the factory's key is that person's", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory"] });
    const reply = linear.commentAs(issue.id, alice, "2");
    expect(parse(linear.commentDelivery(reply))).toEqual({ kind: "answer", ref: { source: "linear", issue: issue.id }, replyId: reply.id, body: "2", at: reply.createdAt, by: { source: "linear", id: alice.id, name: "Alice Example" } });
    const ours = { ...linear.commentAs(issue.id, linear.viewer, "Marshal Factory has a question"), id: linearCommentId(`note:linear:${issue.id}:q`) };
    expect(parse(linear.commentDelivery(ours))).toEqual({ kind: "ignore", why: "bot" });
    expect(parse(linear.commentDelivery(linear.commentAs(issue.id, linear.addUser("GitHub", { app: true }), "linked a PR")))).toEqual({ kind: "ignore", why: "bot" });
  });

  test("another label added to a labeled unstarted issue files nothing, so the person who added it is not taken for the filer", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory"] });
    expect(parse(linear.issueDelivery(issue.id, "update", alice, linear.label(issue.id, "bug", alice).updatedFrom))).toEqual({ kind: "ignore", why: "other_label" });
  });

  test("a factory label inside a label group is not the factory label: adding it files nothing, and it alone does not keep the issue filed", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue();
    const grouped = linear.labelNamed("factory", "Area");
    const before = [...linear.issue(issue.id).labelIds];
    linear.issue(issue.id).labelIds.push(grouped.id);
    expect(parse(linear.issueDelivery(issue.id, "update", alice, { labelIds: before }))).toMatchObject({ kind: "stop", why: "unlabeled" });
  });

  test("archiving or trashing the issue stops the job", () => {
    const { linear, alice, parse } = world();
    const issue = linear.seedIssue({ labels: ["factory"], state: "In Progress" });
    linear.issue(issue.id).archivedAt = NOW.toISOString();
    expect(parse(linear.issueDelivery(issue.id, "update", alice, { archivedAt: null }))).toMatchObject({ kind: "stop", why: "closed" });
    expect(parse({ ...linear.issueDelivery(issue.id, "update", alice, { trashed: null }), data: { ...linear.issueData(issue.id), archivedAt: null, trashed: true } })).toMatchObject({ kind: "stop", why: "closed" });
  });

  test("other resources are ignored", () => {
    const { linear, alice, parse } = world();
    expect(parse({ ...linear.issueDelivery(linear.seedIssue().id, "create", alice), type: "Project" })).toEqual({ kind: "ignore", why: "not_issues" });
  });
});

describe("linearCommentId", () => {
  test("is stable per marker, shaped like a v4 UUID, and recognizable as the factory's own", () => {
    const id = linearCommentId("note:linear:abc:claimed");
    expect(id).toBe(linearCommentId("note:linear:abc:claimed"));
    expect(id).not.toBe(linearCommentId("note:linear:abc:failed"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isFactoryCommentId(id)).toBe(true);
    expect(isFactoryCommentId(crypto.randomUUID()), "a comment Linear made").toBe(false);
  });
});
