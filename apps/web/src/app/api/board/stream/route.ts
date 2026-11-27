import { boardCard, JOB_LIMITS, jobSpendCapUsd } from "@factory/core";
import { listBoard } from "@factory/db";
import { auth } from "../../../../auth";
import { streamBoard } from "../../../../live/board-stream";
import { db, hub } from "../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return streamBoard(request, {
    isOwner: async (headers) => (await auth().enforceOwner(headers)).kind === "owner",
    read: async () => (await listBoard(db().db)).map((row) => boardCard(row, jobSpendCapUsd(process.env, JOB_LIMITS.jobSpendUsd))),
    hub: hub(),
  });
}
