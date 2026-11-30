import { AttemptNumber, can, JobId, type Principal } from "@factory/core";
import type { AttemptSandbox } from "@factory/db";
import { type Lens, type LensResult, WorkspacePath } from "@factory/driver/lens";
import { z } from "zod";
import type { LensReads } from "./reads";

export const LensKind = z.enum(["diff", "tree", "file"]);
const LensQuery = z.strictObject({ attempt: z.coerce.number().pipe(AttemptNumber).optional(), rev: z.enum(["work", "base"]).default("work"), path: WorkspacePath.optional() });

export interface LensRouteDeps {
  principal(headers: Headers): Promise<Principal | null>;
  slotOf(job: JobId, attempt?: AttemptNumber): Promise<AttemptSandbox | null>;
  lens(): Promise<Lens>;
  reads: LensReads;
}

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function lensResponse(request: Request, params: { id: string; kind: string }, deps: LensRouteDeps): Promise<Response> {
  const me = await deps.principal(request.headers);
  if (!me) return json({ ok: false, refusal: "role", detail: "Sign in to read this sandbox." }, 401);
  if (!can(me.role, "read_sandbox")) return json({ ok: false, refusal: "role", detail: "Your role cannot read a sandbox." }, 403);
  const job = JobId.safeParse(decodeURIComponent(params.id));
  const kind = LensKind.safeParse(params.kind);
  const query = LensQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!job.success || !kind.success || !query.success) return json({ ok: false, refusal: "bad_request", detail: "Expected /api/jobs/<job>/lens/diff|tree|file?attempt=&rev=work|base&path=" }, 400);
  if (kind.data === "file" && !query.data.path) return json({ ok: false, refusal: "bad_request", detail: "A file read needs a path." }, 400);
  const slot = await deps.slotOf(job.data, query.data.attempt);
  if (!slot) return json({ ok: false, refusal: "no_sandbox", detail: "This attempt has no sandbox to read." }, 404);
  const { rev, path } = query.data;
  const key = [slot.sandboxId, slot.base, kind.data, rev, path ?? ""].join("\0");
  const result: LensResult<unknown> = await deps.reads.run(key, async () => {
    const lens = await deps.lens();
    if (kind.data === "diff") return lens.diff(slot);
    if (kind.data === "tree") return lens.tree(slot, rev);
    return lens.file(slot, path!, rev);
  });
  return json({ attempt: slot.attempt, ...result }, 200);
}
