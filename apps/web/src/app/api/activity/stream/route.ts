import { newestActivity } from "@factory/db";
import { auth } from "../../../../auth";
import { streamActivity } from "../../../../live/activity-stream";
import { db, hub } from "../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return streamActivity(request, {
    isAdmitted: async (headers) => (await auth().admit(headers)).kind === "admitted",
    newest: () => newestActivity(db().db),
    hub: hub(),
  });
}
