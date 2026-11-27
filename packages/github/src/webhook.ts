import { RepoFullName } from "@factory/core";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { GitSha } from "./http";

/** GitHub caps a payload at 25 MB; the factory's events stay far below this, and the cap bounds what an unsigned body can cost. */
export const WEBHOOK_MAX_BYTES = 10 * 1024 * 1024;

const SIGNATURE = /^sha256=[0-9a-f]{64}$/;

export function verifySignature(secret: string, body: Uint8Array, header: string | null): boolean {
  if (!header || !SIGNATURE.test(header)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(Buffer.from(header.slice("sha256=".length), "hex"), expected);
}

export type GitHubEvent = "check_run" | "check_suite" | "status" | "pull_request" | "pull_request_review" | "push" | "other";

/** What a delivery points at. The receiver maps it to jobs from projections only; the payload never becomes state. */
export interface HintTargets {
  shas: string[];
  prNumbers: number[];
  branches: string[];
  /** A push to the default branch can change every open PR's mergeability. */
  everyPrJob: boolean;
}

export interface Delivery {
  id: string;
  event: GitHubEvent;
  /** `<X-GitHub-Event>.<action>`, as GitHub names it, for the record. */
  name: string;
  repo: RepoFullName | null;
  /** The review state as the webhook spells it, kept so its casing is on record. */
  reviewState: string | null;
  /** Null when the event or its action cannot change what the reactor would read. */
  targets: HintTargets | null;
}

const Repository = z.object({ full_name: RepoFullName, default_branch: z.string() });
const Head = z.object({ sha: GitSha });
const PULL_ACTIONS = ["closed", "reopened", "synchronize", "edited", "ready_for_review", "converted_to_draft"];
const REVIEW_ACTIONS = ["submitted", "dismissed"];

const PAYLOADS = {
  check_run: z.object({ action: z.string(), check_run: z.object({ head_sha: GitSha }) }),
  check_suite: z.object({ action: z.string(), check_suite: z.object({ head_sha: GitSha }) }),
  status: z.object({ sha: GitSha }),
  pull_request: z.object({ action: z.string(), number: z.number().int().positive(), pull_request: z.object({ head: z.object({ ref: z.string() }) }) }),
  pull_request_review: z.object({ action: z.string(), pull_request: z.object({ number: z.number().int().positive(), head: Head }), review: z.object({ state: z.string() }) }),
  push: z.object({ ref: z.string(), after: GitSha }),
} as const;
type Known = keyof typeof PAYLOADS;

const none: HintTargets = { shas: [], prNumbers: [], branches: [], everyPrJob: false };

function targetsOf(event: Known, payload: Record<string, unknown>, repo: z.infer<typeof Repository>): { targets: HintTargets | null; reviewState: string | null } {
  switch (event) {
    case "check_run":
    case "check_suite": {
      const p = PAYLOADS[event].parse(payload);
      const sha = "check_run" in p ? p.check_run.head_sha : p.check_suite.head_sha;
      return { targets: p.action === "completed" ? { ...none, shas: [sha] } : null, reviewState: null };
    }
    case "status":
      return { targets: { ...none, shas: [PAYLOADS.status.parse(payload).sha] }, reviewState: null };
    case "pull_request": {
      const p = PAYLOADS.pull_request.parse(payload);
      return { targets: PULL_ACTIONS.includes(p.action) ? { ...none, prNumbers: [p.number], branches: [p.pull_request.head.ref] } : null, reviewState: null };
    }
    case "pull_request_review": {
      const p = PAYLOADS.pull_request_review.parse(payload);
      return { targets: REVIEW_ACTIONS.includes(p.action) ? { ...none, prNumbers: [p.pull_request.number] } : null, reviewState: p.review.state };
    }
    case "push": {
      const p = PAYLOADS.push.parse(payload);
      return { targets: p.ref === `refs/heads/${repo.default_branch}` ? { ...none, everyPrJob: true } : null, reviewState: null };
    }
  }
}

const isKnown = (event: string): event is Known => Object.hasOwn(PAYLOADS, event);

/** Signature first: nothing in an unsigned body is parsed. A signed body GitHub would never send is a 400. */
export function parseDelivery(headers: Headers, body: Uint8Array, secret: string): { kind: "ok"; delivery: Delivery } | { kind: "refused"; status: 400 | 401 } {
  if (!verifySignature(secret, body, headers.get("x-hub-signature-256"))) return { kind: "refused", status: 401 };
  const id = headers.get("x-github-delivery");
  const header = headers.get("x-github-event");
  if (!id || !header) return { kind: "refused", status: 400 };
  let payload: Record<string, unknown>;
  try {
    payload = z.record(z.string(), z.unknown()).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    return { kind: "refused", status: 400 };
  }
  const action = typeof payload.action === "string" ? payload.action : null;
  const name = action ? `${header}.${action}` : header;
  const repository = Repository.safeParse(payload.repository);
  if (!isKnown(header) || !repository.success) return { kind: "ok", delivery: { id, event: "other", name, repo: repository.success ? repository.data.full_name : null, reviewState: null, targets: null } };
  try {
    const { targets, reviewState } = targetsOf(header, payload, repository.data);
    return { kind: "ok", delivery: { id, event: header, name, repo: repository.data.full_name, reviewState, targets } };
  } catch (error) {
    if (error instanceof z.ZodError) return { kind: "refused", status: 400 };
    throw error;
  }
}
