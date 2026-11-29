import { lensSlotOf } from "@factory/db";
import { auth } from "../../../../../../auth";
import { lensResponse } from "../../../../../../lens/route";
import { db, lens, reads } from "../../../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; kind: string }> }): Promise<Response> {
  return lensResponse(request, await params, {
    isOwner: async (headers) => (await auth().enforceOwner(headers)).kind === "owner",
    slotOf: (job, attempt) => lensSlotOf(db().db, job, attempt),
    lens,
    reads: reads(),
  });
}
