import { FACTORY_ACTOR } from "@factory/core";
import { type Db, saveSourceConnection, type SealingKeys, setSourceState, type SourceConfig, sourceConfig, type SourceInbound, sourceInbound, type SourceOutbound, sourceOutbound, updateSourceConfig } from "@factory/db";
import { LINEAR_FAILED_LABEL, LINEAR_FACTORY_LABEL, linearLabelId } from "@factory/sources";
import { type Fetch, type LinearClient, linearClient, LinearError, REPOSITORY_GROUP } from "@factory/sources/link";
import { sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Refused } from "../failure";
import { readFailureOf } from "../job/read-failure";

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

type Saved = { config: SourceConfig["linear"]; inbound: SourceInbound["linear"]; outbound: SourceOutbound["linear"] };

/** In one transaction, so Linear refusing the new secret rolls the stored one back. */
async function storeThenPublishSecret(deps: ConnectLinearDeps, saved: Saved, secret: string, publish: () => Promise<string>): Promise<string> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('source_connections.linear.webhook'))`);
    await saveSourceConnection(tx, deps.keys, "linear", { ...saved, inbound: { ...saved.inbound, webhookSecret: secret }, state: "connecting" }, FACTORY_ACTOR);
    return publish();
  });
}

async function ensureLabels(client: LinearClient, organizationId: string): Promise<void> {
  const present = await client.workspaceLabels();
  for (const label of LABELS) {
    if (present.some((l) => l.parentId === null && l.name.toLowerCase() === label.name.toLowerCase())) continue;
    try {
      await client.createLabel({ id: linearLabelId(organizationId, label.name), ...label });
    } catch (error) {
      if (!(error instanceof LinearError && error.kind === "conflict")) throw error;
    }
  }
}

const failureDetail = (error: LinearError) =>
  error.kind === "auth" ? `Linear refused the API key: ${error.message}` : error.kind === "outage" ? `Linear could not be reached: ${error.message}` : `Linear refused the setup: ${error.message}`;

export async function connectLinear(deps: ConnectLinearDeps, _input: ConnectLinearInput): Promise<ConnectLinearResult> {
  const [info, inbound, outbound] = await Promise.all([sourceConfig(deps.db, "linear"), sourceInbound(deps.db, deps.keys, "linear"), sourceOutbound(deps.db, deps.keys, "linear")]);
  if (!info || !inbound || !outbound) throw new Refused("Linear is not saved; save it on /setup/linear");
  const client = linearClient(outbound.apiKey, { ...(deps.fetch && { fetch: deps.fetch }), ...(deps.endpoint && { endpoint: deps.endpoint }) });
  try {
    const viewer = await client.viewer();
    const url = linearWebhookUrl(deps.publicUrl);
    const secret = randomBytes(32).toString("hex");
    const webhookId = await storeThenPublishSecret(deps, { config: info.config, inbound, outbound }, secret, async () => {
      const existing = (await client.webhooks()).find((hook) => hook.url === url);
      if (!existing) return (await client.createWebhook({ url, secret, label: WEBHOOK_LABEL })).id;
      await client.updateWebhook(existing.id, { secret, label: WEBHOOK_LABEL });
      return existing.id;
    });
    await ensureLabels(client, viewer.organization.id);
    await updateSourceConfig(deps.db, "linear", { organizationId: viewer.organization.id, organizationName: viewer.organization.name, urlKey: viewer.organization.urlKey, webhookId });
    await setSourceState(deps.db, "linear", "connected");
    return { kind: "connected", organization: viewer.organization.name, webhookId };
  } catch (error) {
    if (!(error instanceof LinearError)) throw error;
    const detail = failureDetail(error);
    await setSourceState(deps.db, "linear", "failed", detail);
    if (readFailureOf(error) === "outage") throw error;
    return { kind: "failed", detail };
  }
}
