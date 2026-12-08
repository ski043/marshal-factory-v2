import type { ConnectedSource } from "@factory/core";
import { type Db, linkIdentity, type SealingKeys, sourceConfig, sourceInbound } from "@factory/db";
import { acceptState, issueState } from "../oauth-state";
import type { LinkProvider, ProvedIdentity } from "./providers";

export const LINK_OUTCOMES = ["linked", "relinked", "moved", "wrong_workspace", "bad_state", "not_connected", "exchange_failed"] as const;
export type LinkOutcome = (typeof LINK_OUTCOMES)[number];

/** The factory's OAuth client at a provider, and the workspace a link must prove membership of. */
export interface LinkClient {
  clientId: string;
  clientSecret: string;
  workspaceId: string;
}

const stateContext = (provider: ConnectedSource) => `link:${provider}`;

export const linkPath = (provider: ConnectedSource) => `/account/link/${provider}`;
export const callbackPath = (provider: ConnectedSource) => `${linkPath(provider)}/callback`;

/** Null until the owner has connected the source and given it an OAuth client: then a member can only be told to ask the owner. */
export async function linkClient(db: Db, keys: SealingKeys, provider: ConnectedSource): Promise<LinkClient | null> {
  const connection = await sourceConfig(db, provider);
  if (connection?.state !== "connected" || !connection.config.oauthClientId) return null;
  const clientSecret = (await sourceInbound(db, keys, provider))?.oauthClientSecret;
  if (!clientSecret) return null;
  const workspaceId = "teamId" in connection.config ? connection.config.teamId : connection.config.organizationId;
  return { clientId: connection.config.oauthClientId, clientSecret, workspaceId };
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

/** Where the start route sends the browser. It carries nothing about who the person is at the provider: only the provider can prove that. */
export async function startLink(deps: LinkDeps, provider: ConnectedSource, me: LinkSession): Promise<URL | null> {
  if (!deps.client) return null;
  const state = await issueState(deps.db, deps.secret, stateContext(provider), me.sessionId, deps.now);
  return deps.provider.authorizeUrl({ clientId: deps.client.clientId, redirectUri: deps.redirectUri, state, workspaceId: deps.client.workspaceId });
}

export async function finishLink(deps: LinkDeps, provider: ConnectedSource, me: LinkSession, query: { state: string | null; code: string | null }): Promise<LinkOutcome> {
  if (!(await acceptState(deps.db, deps.secret, stateContext(provider), me.sessionId, query.state, deps.now))) return "bad_state";
  if (!deps.client) return "not_connected";
  if (!query.code) return "exchange_failed";
  let proved: ProvedIdentity;
  try {
    proved = await deps.provider.exchange({ code: query.code, clientId: deps.client.clientId, clientSecret: deps.client.clientSecret, redirectUri: deps.redirectUri });
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", msg: "identity link exchange failed", provider, error: error instanceof Error ? error.message : String(error) }));
    return "exchange_failed";
  }
  if (proved.workspaceId !== deps.client.workspaceId) return "wrong_workspace";
  const result = await linkIdentity(deps.db, me.userId, { provider, ...proved }, new Date(deps.now));
  if (result.kind === "moved") console.warn(JSON.stringify({ level: "info", msg: "identity link moved", provider, externalId: proved.externalId, from: result.from, to: me.userId }));
  return result.kind;
}
