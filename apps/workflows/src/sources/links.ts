import type { ExternalSource } from "@factory/core";
import { patchSourceConnection, type Queryable, type SealingKeys, sourceConfig, sourceOutbound } from "@factory/db";
import type { PrReader } from "@factory/github";
import { githubLink, type LinearClient, linearClient, type LinearClientOptions, linearLink, type LinearLinkConfig, type SourceLink } from "@factory/sources/link";

export interface LinearConnection {
  client: LinearClient;
  config: LinearLinkConfig;
}

export interface LinkSources {
  github: () => Promise<PrReader | null>;
  linear: () => Promise<LinearConnection | null>;
}

export type SourceLinks = { readonly [S in ExternalSource]: () => Promise<SourceLink<S> | null> };

export function sourceLinks(db: Queryable, from: LinkSources): SourceLinks {
  return {
    github: async () => {
      const reader = await from.github();
      return reader ? githubLink(reader, db) : null;
    },
    linear: async () => {
      const connection = await from.linear();
      return connection ? linearLink(connection.client, db, connection.config) : null;
    },
  };
}

export const linkOf = <S extends ExternalSource>(links: SourceLinks, source: S): Promise<SourceLink<S> | null> => (links[source] as () => Promise<SourceLink<S> | null>)();

export async function linearConnection(db: Queryable, keys: SealingKeys, options: LinearClientOptions = {}): Promise<LinearConnection | null> {
  const info = await sourceConfig(db, "linear");
  const organizationId = info?.config.organizationId;
  const outbound = info && organizationId ? await sourceOutbound(db, keys, "linear") : null;
  if (!info || !organizationId || !outbound) return null;
  const onKeyRefused = async (error: Error) => {
    await patchSourceConnection(db, "linear", info.updatedAt, { state: "failed", detail: `Linear refused the API key: ${error.message}` });
  };
  return { client: linearClient(outbound.apiKey, { ...options, onKeyRefused }), config: { defaultRepo: info.config.defaultRepo, organizationId } };
}

export const NO_LINKS: SourceLinks = { github: async () => null, linear: async () => null };
