"use server";

import { JobId, parseCursor } from "@factory/core";
import { requirePrincipal } from "../principal";
import { db } from "../services";
import { loadOlderRows } from "./job-view";
import type { OlderRows } from "./timeline";

export async function olderRows(job: string, before: string, through: string): Promise<OlderRows | null> {
  await requirePrincipal();
  const id = JobId.safeParse(job);
  const beforeCursor = parseCursor(before);
  const throughCursor = parseCursor(through);
  if (!id.success || !beforeCursor || !throughCursor) return null;
  return loadOlderRows(db().db, id.data, beforeCursor, throughCursor);
}
