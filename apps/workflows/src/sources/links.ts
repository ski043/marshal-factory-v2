import type { ExternalSource } from "@factory/core";
import { type Queryable, type SealingKeys, sourceConfig, sourceOutbound } from "@factory/db";
import type { PrReader } from "@factory/github";
import { githubLink, type LinearClient, linearClient, type LinearClientOptions, linearLink, type LinearLinkConfig, type SourceLink } from "@factory/sources/link";

export type SourceLinks = { readonly [S in ExternalSource]: SourceLink<S> | null };

export interface LinearConnection {
  client: LinearClient;
  config: LinearLinkConfig;
}

export const sourceLinks = (db: Queryable, github: PrReader | null, linear: LinearConnection | null): SourceLinks => ({
  github: github ? githubLink(github, db) : null,
  linear: linear ? linearLink(linear.client, db, linear.config) : null,
});

/** Null until the owner's connection is checked and connected, so a key that failed its check never writes to Linear. */
export async function linearConnection(db: Queryable, keys: SealingKeys, options: LinearClientOptions = {}): Promise<LinearConnection | null> {
  const info = await sourceConfig(db, "linear");
  if (info?.state !== "connected") return null;
  const organizationId = info.config.organizationId;
  const outbound = organizationId ? await sourceOutbound(db, keys, "linear") : null;
  return outbound && organizationId ? { client: linearClient(outbound.apiKey, options), config: { defaultRepo: info.config.defaultRepo, organizationId } } : null;
}
