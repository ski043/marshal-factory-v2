"use server";

import { actorOf, checkApiKey, isProviderId } from "@factory/core";
import { deleteConnection, saveConnection } from "@factory/db";
import { redirect } from "next/navigation";
import { requireOwner } from "../../../owner";
import { db, sealingKey } from "../../../services";
import { CONNECT_PATH, type KeyFormState } from "./result";

export async function saveApiKey(_previous: KeyFormState, form: FormData): Promise<KeyFormState> {
  const owner = await requireOwner();
  const provider = form.get("provider");
  if (!isProviderId(provider)) return { error: "Unknown provider." };
  const key = checkApiKey(provider, String(form.get("apiKey") ?? ""));
  if (key.kind === "refused") return { error: key.reason };
  await saveConnection(db().db, sealingKey(), provider, { method: "api_key", apiKey: key.key }, actorOf(owner.id));
  redirect(`${CONNECT_PATH}?result=saved&provider=${provider}`);
}

export async function disconnect(form: FormData): Promise<void> {
  await requireOwner();
  const provider = form.get("provider");
  if (!isProviderId(provider)) redirect(CONNECT_PATH);
  const deleted = await deleteConnection(db().db, provider);
  redirect(`${CONNECT_PATH}?result=${deleted ? "disconnected" : "not_connected"}&provider=${provider}`);
}
