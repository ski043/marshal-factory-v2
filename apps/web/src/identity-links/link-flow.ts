import type { ConnectedSource } from "@factory/core";
import { type Db, linkIdentity, type SealingKeys, type SourceConnectionInfo, sourceConfig, sourceInbound, workspaceOf } from "@factory/db";
import { acceptState, issueState, type StateFlow } from "../oauth-state";
import type { LinkProvider, ProvedIdentity } from "./providers";

export const LINK_OUTCOMES = ["linked", "relinked", "moved", "wrong_workspace", "bad_state", "not_connected", "exchange_failed"] as const;
export type LinkOutcome = (typeof LINK_OUTCOMES)[number];

export const LINK_STATE_TTL_MS = 10 * 60 * 1000;
const stateFlow = (source: ConnectedSource): StateFlow => ({ context: `link:${source}`, ttlMs: LINK_STATE_TTL_MS });

/** The factory's OAuth client at a provider, and the workspace a link must prove membership of. */
export interface LinkClient {
  clientId: string;
  clientSecret: string;
  workspaceId: string;
}

export const callbackPath = (source: ConnectedSource) => `/account/link/${source}/callback`;

function linkOffer(source: ConnectedSource, connection: SourceConnectionInfo<ConnectedSource> | null): { clientId: string; workspaceId: string } | null {
  if (connection?.state !== "connected") return null;
  const clientId = connection.config.oauthClientId;
  const workspaceId = workspaceOf(source, connection.config);
  return clientId && workspaceId ? { clientId, workspaceId } : null;
}

export const linkable = (source: ConnectedSource, connection: SourceConnectionInfo<ConnectedSource> | null): boolean => linkOffer(source, connection) !== null;

/** Null until the owner has connected the source and given it an OAuth client: then a member can only be told to ask the owner. */
export async function linkClient(db: Db, keys: SealingKeys, source: ConnectedSource): Promise<LinkClient | null> {
  const client = linkOffer(source, await sourceConfig(db, source));
  if (!client) return null;
  const clientSecret = (await sourceInbound(db, keys, source))?.oauthClientSecret;
  return clientSecret ? { ...client, clientSecret } : null;
}

export interface LinkSession {
  userId: string;
  sessionId: string;
}

export interface LinkDeps {
  db: Db;
  secret: string;
  provider: LinkProvider;
  client: LinkClient | null;
  redirectUri: string;
  now: number;
}

/** Where the start action sends the browser. It carries nothing about who the person is at the provider: only the provider can prove that. */
export async function startLink(deps: LinkDeps, me: LinkSession): Promise<URL | null> {
  if (!deps.client) return null;
  const state = await issueState(deps.db, deps.secret, stateFlow(deps.provider.source), me.sessionId, deps.now);
  return deps.provider.authorizeUrl({ clientId: deps.client.clientId, redirectUri: deps.redirectUri, state, workspaceId: deps.client.workspaceId });
}

export async function finishLink(deps: LinkDeps, me: LinkSession, query: { state: string | null; code: string | null }): Promise<LinkOutcome> {
  const source = deps.provider.source;
  if (!(await acceptState(deps.db, deps.secret, stateFlow(source), me.sessionId, query.state, deps.now))) return "bad_state";
  if (!deps.client) return "not_connected";
  if (!query.code) return "exchange_failed";
  let proved: ProvedIdentity;
  try {
    proved = await deps.provider.exchange({ code: query.code, clientId: deps.client.clientId, clientSecret: deps.client.clientSecret, redirectUri: deps.redirectUri });
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", msg: "identity link exchange failed", provider: source, error: error instanceof Error ? error.message : String(error) }));
    return "exchange_failed";
  }
  if (proved.workspaceId !== deps.client.workspaceId) return "wrong_workspace";
  const result = await linkIdentity(deps.db, me.userId, { provider: source, ...proved }, new Date(deps.now));
  if (result.kind === "moved") console.info(JSON.stringify({ level: "info", msg: "identity link moved", provider: source, externalId: proved.externalId, from: result.from, to: me.userId }));
  return result.kind;
}
