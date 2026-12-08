import { FACTORY_ACTOR } from "@factory/core";
import { type Db, saveSourceConnection, type SealingKeys, setSourceState, sourceConfig, sourceInbound, sourceOutbound, updateSourceConfig } from "@factory/db";
import { LINEAR_FAILED_LABEL, LINEAR_FACTORY_LABEL, linearLabelId } from "@factory/sources";
import { type Fetch, linearClient, LinearError, REPOSITORY_GROUP } from "@factory/sources/link";
import { sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Refused } from "../failure";

export const ConnectLinearInput = z.strictObject({ savedAt: z.iso.datetime({ offset: true }) });
export type ConnectLinearInput = z.infer<typeof ConnectLinearInput>;

export interface ConnectLinearDeps {
  db: Db;
  keys: SealingKeys;
  publicUrl: string;
  fetch?: Fetch;
  endpoint?: string;
}

export type ConnectLinearResult = { kind: "connected"; organization: string; webhookId: string } | { kind: "failed"; detail: string };

const WEBHOOK_LABEL = "Marshal Factory";

const LABELS = [
  { name: LINEAR_FACTORY_LABEL, color: "#5e6ad2", isGroup: false },
  { name: LINEAR_FAILED_LABEL, color: "#eb5757", isGroup: false },
  { name: REPOSITORY_GROUP, color: "#95a2b3", isGroup: true },
] as const;

export const linearWebhookUrl = (publicUrl: string) => new URL("/api/linear/webhook", publicUrl).toString();

/**
 * Checks the owner's API key, points one webhook at this factory and makes the labels it reads. Every step finds what a
 * run before it made, so a retry converges. The webhook secret is stored before Linear gets it, in one transaction, so a
 * refused publish leaves the old secret on both sides.
 */
export async function connectLinear(deps: ConnectLinearDeps, _input: ConnectLinearInput): Promise<ConnectLinearResult> {
  const [info, inbound, outbound] = await Promise.all([sourceConfig(deps.db, "linear"), sourceInbound(deps.db, deps.keys, "linear"), sourceOutbound(deps.db, deps.keys, "linear")]);
  if (!info || !inbound || !outbound) throw new Refused("Linear is not saved; save it on /setup/linear");
  const client = linearClient(outbound.apiKey, { ...(deps.fetch && { fetch: deps.fetch }), ...(deps.endpoint && { endpoint: deps.endpoint }) });
  try {
    const viewer = await client.viewer();
    const url = linearWebhookUrl(deps.publicUrl);
    const secret = randomBytes(32).toString("hex");
    const webhookId = await deps.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('source_connections.linear.webhook'))`);
      await saveSourceConnection(tx, deps.keys, "linear", { config: info.config, inbound: { ...inbound, webhookSecret: secret }, outbound, state: "connecting" }, FACTORY_ACTOR);
      const existing = (await client.webhooks()).find((hook) => hook.url === url);
      if (!existing) return (await client.createWebhook({ url, secret, label: WEBHOOK_LABEL })).id;
      await client.updateWebhook(existing.id, { secret, label: WEBHOOK_LABEL });
      return existing.id;
    });
    const present = await client.workspaceLabels();
    for (const label of LABELS) {
      if (present.some((l) => l.parentId === null && l.name.toLowerCase() === label.name.toLowerCase())) continue;
      try {
        await client.createLabel({ id: linearLabelId(viewer.organization.id, label.name), ...label });
      } catch (error) {
        if (!(error instanceof LinearError && error.kind === "conflict")) throw error;
      }
    }
    await updateSourceConfig(deps.db, "linear", { organizationId: viewer.organization.id, organizationName: viewer.organization.name, urlKey: viewer.organization.urlKey, webhookId });
    await setSourceState(deps.db, "linear", "connected");
    return { kind: "connected", organization: viewer.organization.name, webhookId };
  } catch (error) {
    if (!(error instanceof LinearError)) throw error;
    const detail = error.kind === "auth" ? `Linear refused the API key: ${error.message}` : error.kind === "outage" ? `Linear could not be reached: ${error.message}` : `Linear refused the setup: ${error.message}`;
    await setSourceState(deps.db, "linear", "failed", detail);
    // An outage may pass; Render retries the run. A refusal will not, so the run ends here and the page shows why.
    if (error.kind === "outage") throw error;
    return { kind: "failed", detail };
  }
}
