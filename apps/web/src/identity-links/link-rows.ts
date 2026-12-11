import { CONNECTED_SOURCES, type ConnectedSource } from "@factory/core";
import { type Db, type IdentityLink, identitiesOf, sourceConfig, workspaceOf } from "@factory/db";
import { linkable } from "./link-flow";

export type LinkConnection = "linkable" | "ask_owner" | "unavailable";

export interface LinkRow {
  provider: ConnectedSource;
  connection: LinkConnection;
  link: { displayName: string; inConnectedWorkspace: boolean } | null;
}

async function linkRow(db: Db, provider: ConnectedSource, link: IdentityLink | null): Promise<LinkRow | null> {
  try {
    const connection = await sourceConfig(db, provider);
    if (!link && !connection) return null;
    const inConnectedWorkspace = connection !== null && link !== null && workspaceOf(provider, connection.config) === link.workspaceId;
    return { provider, connection: linkable(provider, connection) ? "linkable" : "ask_owner", link: link && { displayName: link.displayName, inConnectedWorkspace } };
  } catch (error) {
    console.error(JSON.stringify({ level: "error", msg: "source connection unreadable", provider, error: error instanceof Error ? error.message : String(error) }));
    return { provider, connection: "unavailable", link: link && { displayName: link.displayName, inConnectedWorkspace: false } };
  }
}

export async function linkRows(db: Db, userId: string): Promise<LinkRow[]> {
  const links = await identitiesOf(db, userId);
  const rows = await Promise.all(CONNECTED_SOURCES.map((provider) => linkRow(db, provider, links.find((l) => l.provider === provider) ?? null)));
  return rows.filter((row) => row !== null);
}
