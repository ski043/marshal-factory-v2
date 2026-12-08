import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Linear asks a receiver to refuse a delivery whose webhookTimestamp is more than a minute from its own clock. */
export const LINEAR_MAX_SKEW_MS = 60_000;

const SIGNATURE = /^[0-9a-f]{64}$/;

const Named = z.object({ id: z.string(), name: z.string() });

export const LinearIssueData = z.object({
  id: z.uuid(),
  title: z.string().default(""),
  description: z.string().nullish(),
  labels: z.array(Named).default([]),
  state: z.object({ type: z.string() }).nullish(),
});

export const LinearCommentData = z.object({
  id: z.uuid(),
  body: z.string().default(""),
  issueId: z.uuid().nullish(),
  createdAt: z.iso.datetime({ offset: true }),
  userId: z.string().nullish(),
  botActor: z.unknown().nullish(),
});

/** Only the fields the factory reads. Linear sends more, and a field it adds later changes nothing here. */
export const LinearPayload = z.object({
  action: z.string(),
  type: z.string(),
  organizationId: z.string(),
  webhookTimestamp: z.number(),
  actor: z.object({ id: z.string(), type: z.string(), name: z.string().default("") }).nullish(),
  data: z.record(z.string(), z.unknown()),
  updatedFrom: z.record(z.string(), z.unknown()).nullish(),
});
export type LinearPayload = z.infer<typeof LinearPayload>;

export interface LinearDelivery {
  id: string;
  payload: LinearPayload;
}

export type LinearVerdict = { kind: "ok"; delivery: LinearDelivery } | { kind: "refused"; status: 400 | 401; why: "no_delivery_id" | "bad_signature" | "malformed" | "stale" };

/** `Linear-Signature` is the hex HMAC-SHA256 of the raw body. The timestamp inside the signed body bounds a replay. */
export function verifyLinearDelivery(headers: Headers, body: Uint8Array, secret: string, now: Date): LinearVerdict {
  const id = headers.get("linear-delivery");
  if (!id || id.length > 100) return { kind: "refused", status: 400, why: "no_delivery_id" };
  const signature = headers.get("linear-signature")?.toLowerCase() ?? "";
  const expected = createHmac("sha256", secret).update(body).digest();
  if (!SIGNATURE.test(signature) || !timingSafeEqual(Buffer.from(signature, "hex"), expected)) return { kind: "refused", status: 401, why: "bad_signature" };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { kind: "refused", status: 400, why: "malformed" };
  }
  const payload = LinearPayload.safeParse(json);
  if (!payload.success) return { kind: "refused", status: 400, why: "malformed" };
  if (Math.abs(now.getTime() - payload.data.webhookTimestamp) > LINEAR_MAX_SKEW_MS) return { kind: "refused", status: 401, why: "stale" };
  return { kind: "ok", delivery: { id, payload: payload.data } };
}
