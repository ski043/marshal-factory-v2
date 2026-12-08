import { ConnectedSource } from "@factory/core";
import { notFound } from "next/navigation";
import { authConfig } from "../auth";
import { db, sealingKey } from "../services";
import { callbackPath, type LinkDeps, linkClient, type LinkOutcome } from "./link-flow";
import { endpointsAt, linkProviders } from "./providers";

export function providerOf(param: string): ConnectedSource {
  const parsed = ConnectedSource.safeParse(param);
  if (!parsed.success) notFound();
  return parsed.data;
}

export async function linkDeps(provider: ConnectedSource): Promise<LinkDeps> {
  const config = authConfig(process.env);
  const database = db().db;
  return {
    db: database,
    secret: config.secret,
    provider: linkProviders({ fetch, at: endpointsAt(process.env) })[provider],
    client: await linkClient(database, sealingKey(), provider),
    redirectUri: new URL(callbackPath(provider), config.baseURL).href,
    now: Date.now(),
  };
}

export const accountNotice = (provider: ConnectedSource, outcome: LinkOutcome): URL => new URL(`/account?link=${outcome}&provider=${provider}`, authConfig(process.env).baseURL);
