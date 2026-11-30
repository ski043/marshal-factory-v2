import { lensSlotOf } from "@factory/db";
import { lensResponse } from "../../../../../../lens/route";
import { principalFrom } from "../../../../../../principal";
import { db, lens, reads } from "../../../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; kind: string }> }): Promise<Response> {
  return lensResponse(request, await params, {
    principal: principalFrom,
    slotOf: (job, attempt) => lensSlotOf(db().db, job, attempt),
    lens,
    reads: reads(),
  });
}
