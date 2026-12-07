import { boardCard } from "@factory/core";
import { listBoard } from "@factory/db";
import { auth } from "../../../../auth";
import { streamBoard } from "../../../../live/board-stream";
import { db, hub } from "../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return streamBoard(request, {
    isAdmitted: async (headers) => (await auth().admit(headers)).kind === "admitted",
    read: async () => (await listBoard(db().db)).map((row) => boardCard(row)),
    hub: hub(),
  });
}
