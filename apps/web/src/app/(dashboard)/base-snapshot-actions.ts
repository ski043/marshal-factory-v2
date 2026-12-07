"use server";

import { baseBuildAgainKey } from "@factory/core";
import { newestBaseSnapshotOverview } from "@factory/db";
import { redirect } from "next/navigation";
import { requireCan } from "../../principal";
import { db, tasks } from "../../services";

export async function buildBaseSnapshotAgain(): Promise<void> {
  await requireCan("change_settings");
  const overview = await newestBaseSnapshotOverview(db().db);
  if (overview?.state.kind !== "exhausted") redirect("/");
  try {
    await (await tasks()).start("buildBaseSnapshot", [], baseBuildAgainKey(overview.newest.id));
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "buildBaseSnapshot did not start", error: String(error) }));
    redirect("/?base=not_started");
  }
  redirect("/?base=started");
}
