import { ingestKey, type TaskStarter } from "@factory/core";
import { type Db, recordSourceDelivery } from "@factory/db";
import { WEBHOOK_MAX_BYTES } from "@factory/github";
import { admits, linearIssues, type SourceEvent, verifyLinearDelivery } from "@factory/sources";
import { readCapped } from "../lib/read-capped";
import { verdictOf } from "../lib/source-verdict";

export interface LinearInbound {
  webhookSecret: string | null;
  organizationId: string | null;
}

export interface LinearWebhookDeps {
  db: Db;
  tasks: () => Promise<TaskStarter>;
  inbound: () => Promise<LinearInbound | null>;
  afterResponse: (work: () => Promise<void>) => void;
  clock?: () => Date;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

const log = (msg: string, fields: Record<string, unknown>) => console.error(JSON.stringify({ level: "info", component: "linear-webhook", msg, ...fields }));

/** Verifies, records and answers within Linear's timeout; the event itself applies in an ingestSource run started after the response. */
export async function handleLinearWebhook(request: Request, deps: LinearWebhookDeps): Promise<Response> {
  const clock = deps.clock ?? (() => new Date());
  const say = deps.log ?? log;
  const receivedAt = clock();
  const body = await readCapped(request, WEBHOOK_MAX_BYTES);
  if (!body) return new Response("payload too large", { status: 413 });
  const inbound = await deps.inbound();
  if (!inbound?.webhookSecret) {
    say("no Linear webhook secret; connect Linear on /setup/linear", {});
    return new Response("linear is not connected", { status: 503 });
  }
  const verdict = verifyLinearDelivery(request.headers, body, inbound.webhookSecret, receivedAt);
  if (verdict.kind === "refused") {
    say("delivery refused", { status: verdict.status, why: verdict.why, delivery: request.headers.get("linear-delivery")?.slice(0, 100) ?? null });
    return new Response(null, { status: verdict.status });
  }
  const { delivery } = verdict;
  const foreign = inbound.organizationId !== null && delivery.payload.organizationId !== inbound.organizationId;
  const event: SourceEvent = foreign ? { kind: "ignore", why: "outsider" } : linearIssues.parse(delivery);
  const admitted = await admits(deps.db, event);
  const name = `${delivery.payload.type}.${delivery.payload.action}`;
  const { duplicate } = await recordSourceDelivery(deps.db, "linear", delivery.id, { event: name, verdict: verdictOf(event, admitted), ms: Math.max(0, clock().getTime() - receivedAt.getTime()) });
  say("delivery recorded", { delivery: delivery.id, event: name, duplicate, admitted });
  if (admitted && !duplicate) deps.afterResponse(() => ingestLater(deps, delivery.id, event));
  return new Response(null, { status: 202 });
}

async function ingestLater(deps: LinearWebhookDeps, delivery: string, event: SourceEvent) {
  try {
    await (await deps.tasks()).start("ingestSource", [{ delivery, event }], ingestKey("linear", delivery));
  } catch (error) {
    (deps.log ?? log)("ingestSource did not start; the next poll applies the event", { delivery, error: String(error) });
  }
}
