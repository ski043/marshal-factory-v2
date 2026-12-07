import { baseSnapshotPhase, type SetupFacts, type WebhookSetup } from "@factory/core";
import { newestBaseSnapshotOverview } from "./base-snapshots";
import { listConnections } from "./connections";
import { recentDeliveries } from "./deliveries";
import { storedGitHubApp, webhookSecret } from "./github-app";
import type { Queryable } from "./pool";
import { listRepos } from "./repos";
import { jobs } from "./schema";
import type { SealingKeys } from "./sealed";

export async function loadSetupFacts(db: Queryable, keys: SealingKeys, serverKey: boolean): Promise<SetupFacts> {
  const [app, secret, deliveries, connections, overview, repos, job] = await Promise.all([
    storedGitHubApp(db),
    webhookSecret(db, keys),
    recentDeliveries(db, 1),
    listConnections(db),
    newestBaseSnapshotOverview(db),
    listRepos(db),
    db.select({ id: jobs.id }).from(jobs).limit(1),
  ]);
  const webhook: WebhookSetup = secret === null ? "no_secret" : deliveries.length === 0 ? "secret_stored" : "delivering";
  return {
    gitHubApp: app !== null,
    webhook,
    providerConnected: connections.length > 0,
    serverKey,
    baseSnapshot: baseSnapshotPhase(overview?.state ?? null),
    enabledRepo: repos.some((repo) => repo.enabled),
    anyJob: job.length > 0,
  };
}
