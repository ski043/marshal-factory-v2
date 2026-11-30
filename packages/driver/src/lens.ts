import { type SandboxId, sanitizeDisplay, scrubLines, scrubText } from "@factory/core";
import { type SandboxApi, statusOf } from "@factory/sandbox";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { shellQuote as q } from "./protocol";

export { shellQuote } from "./protocol";

const isConfinedRelative = (path: string) => !path.startsWith("/") && !path.includes("\0") && !path.split("/").some((part) => part === ".." || part === "");
export const WorkspacePath = z.string().min(1).max(1_024).refine(isConfinedRelative, "a relative path inside the workspace, no .. and no NUL").brand<"WorkspacePath">();
export type WorkspacePath = z.infer<typeof WorkspacePath>;
export const Sha = z.string().regex(/^[0-9a-f]{40}$/, "a 40-character git sha");

export interface LensSlot {
  sandboxId: SandboxId;
  workspace: string;
  base: string;
}
export type LensRefusal = "no_sandbox" | "expired" | "unreachable" | "timeout" | "not_found" | "not_a_file" | "binary" | "outside_workspace";
export type LensResult<T> = { ok: true; value: T; takenAt: Date } | { ok: false; refusal: LensRefusal; detail: string };

const Change = z.enum(["added", "modified", "deleted"]);
const Rev = z.enum(["work", "base"]);
export type Rev = z.infer<typeof Rev>;

const Notice = z.strictObject({ reason: z.enum(["type_changed", "not_a_file", "unreadable", "cut"]), detail: z.string() });
const DiffFile = z.strictObject({
  path: z.string(),
  status: Change,
  binary: z.boolean(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  hunks: z.array(z.strictObject({ header: z.string(), lines: z.array(z.strictObject({ kind: z.enum(["add", "del", "ctx"]), text: z.string() })) })),
  notices: z.array(Notice),
});
const DiffView = z.strictObject({ base: Sha, files: z.array(DiffFile), omitted: z.number().int().nonnegative(), truncated: z.boolean() });
const TreeEntry = z.strictObject({ path: z.string(), kind: z.enum(["file", "link", "dir"]), size: z.number().int().nonnegative().nullable(), changed: Change.nullable() });
const TreeView = z.strictObject({ rev: Rev, entries: z.array(TreeEntry), truncated: z.boolean() });
const FileView = z.strictObject({ path: z.string(), rev: Rev, size: z.number().int().nonnegative(), text: z.string(), truncated: z.boolean() });
export type DiffView = z.infer<typeof DiffView>;
export type DiffFile = z.infer<typeof DiffFile>;
export type DiffNotice = z.infer<typeof Notice>;
export type TreeView = z.infer<typeof TreeView>;
export type TreeEntry = z.infer<typeof TreeEntry>;
export type FileView = z.infer<typeof FileView>;

const Timings = z.strictObject({ readTreeMs: z.number(), hashMs: z.number(), queryMs: z.number() });
const Reply = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: z.unknown(), timings: Timings }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(["not_found", "not_a_file", "binary", "outside_workspace"]), detail: z.string() }),
]);
export type InspectorTimings = z.infer<typeof Timings>;

export const LENS_LIMITS = {
  files: 200,
  diffBytes: 512 * 1_024,
  fileDiffBytes: 64 * 1_024,
  fileBytes: 256 * 1_024,
  treeEntries: 5_000,
  lineChars: 2_000,
  wallMs: 30_000,
  cacheMs: 2_000,
  concurrent: 4,
} as const;
export type LensLimits = { [K in keyof typeof LENS_LIMITS]: number };

const REPLY_MAX_CHARS = 8 * 1024 * 1024;

export interface Lens {
  diff(slot: LensSlot): Promise<LensResult<DiffView>>;
  tree(slot: LensSlot, rev: Rev): Promise<LensResult<TreeView>>;
  file(slot: LensSlot, path: WorkspacePath, rev: Rev): Promise<LensResult<FileView>>;
}

export interface InspectorScript {
  code: string;
  sha12: string;
}

export function loadLensScript(driverDist: string): InspectorScript {
  let code: string;
  try {
    code = readFileSync(`${driverDist}/lens.mjs`, "utf8");
  } catch (error) {
    throw new Error(`${driverDist}/lens.mjs is missing; run bun run build:driver`, { cause: error });
  }
  return { code, sha12: createHash("sha256").update(code).digest("hex").slice(0, 12) };
}

type Request = { verb: "diff" } | { verb: "tree"; rev: Rev } | { verb: "file"; rev: Rev; path: WorkspacePath };

export function inspectorCommand(script: InspectorScript, slot: LensSlot, request: Request, limits: LensLimits): string {
  const marker = `LENS_${script.sha12}`;
  if (script.code.split("\n").includes(marker)) throw new Error("the inspector holds its own here-document marker");
  const { files, diffBytes, fileDiffBytes, fileBytes, treeEntries } = limits;
  const arg = JSON.stringify({ ...request, workspace: slot.workspace, base: slot.base, limits: { files, diffBytes, fileDiffBytes, fileBytes, treeEntries } });
  return `node --input-type=module - ${q(arg)} <<'${marker}'\n${script.code}\n${marker}\n`;
}

const clean = (text: string) => scrubText(sanitizeDisplay(text));

/** A file's lines are scrubbed as one text, so a secret across lines is redacted on each of them. */
function cleanFileDiff(file: DiffFile): DiffFile {
  const texts = scrubLines(file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text)));
  let at = 0;
  return {
    ...file,
    path: clean(file.path),
    hunks: file.hunks.map((hunk) => ({ header: clean(hunk.header), lines: hunk.lines.map((line) => ({ kind: line.kind, text: texts[at++] ?? "" })) })),
    notices: file.notices.map((notice) => ({ reason: notice.reason, detail: clean(notice.detail) })),
  };
}

const cleanDiff = (view: DiffView): DiffView => ({ ...view, files: view.files.map(cleanFileDiff) });
const cleanTree = (view: TreeView): TreeView => ({ ...view, entries: view.entries.map((entry) => ({ ...entry, path: clean(entry.path) })) });
const cleanFile = (view: FileView): FileView => ({ ...view, path: clean(view.path), text: clean(view.text) });

const RETRYABLE = [429, 503];

export interface LensOptions {
  clock: () => Date;
  limits?: Partial<LensLimits>;
  /** Called once, on the first read. */
  script: () => InspectorScript;
  /** Called with the inspector's own timings after each read that it answered. */
  onTimings?: (timings: InspectorTimings) => void;
}

type Exec = { kind: "exit"; code: number; stdout: string; stderr: string } | { kind: "failed"; refusal: "expired" | "unreachable" | "timeout"; detail: string };

async function execOnce(api: SandboxApi, slot: LensSlot, command: string, wallMs: number): Promise<Exec> {
  const deadline = AbortSignal.timeout(wallMs);
  let stdout = "";
  let stderr = "";
  for (let attempt = 0; ; attempt++) {
    try {
      const stream = await api.exec(slot.sandboxId, command, undefined, deadline);
      for await (const raw of stream) {
        const event = raw as { type?: string; stream?: string; data?: string; exit_code?: number };
        if (event.type === "exit") return { kind: "exit", code: event.exit_code ?? -1, stdout, stderr };
        if (event.type !== "output" || typeof event.data !== "string") continue;
        if (event.stream === "stderr") stderr = (stderr + event.data).slice(-4_000);
        else if (stdout.length + event.data.length > REPLY_MAX_CHARS) return { kind: "failed", refusal: "unreachable", detail: "the inspector's reply was larger than any view it can send" };
        else stdout += event.data;
      }
      return { kind: "failed", refusal: "unreachable", detail: "the exec ended without an exit event" };
    } catch (error) {
      if (deadline.aborted) return { kind: "failed", refusal: "timeout", detail: `the sandbox did not answer within ${wallMs} ms` };
      const status = statusOf(error);
      if (status === 404 || status === 410) return { kind: "failed", refusal: "expired", detail: `the sandbox is gone (${status})` };
      if (status !== undefined && RETRYABLE.includes(status) && attempt < 3) {
        await sleep(500 * (attempt + 1), undefined, { signal: deadline }).catch(() => {});
        continue;
      }
      return { kind: "failed", refusal: "unreachable", detail: error instanceof Error ? error.message.slice(0, 500) : String(error) };
    }
  }
}

export function createLens(api: SandboxApi, opts: LensOptions): Lens {
  const limits: LensLimits = { ...LENS_LIMITS, ...opts.limits };
  let script: InspectorScript | undefined;

  async function read<T>(slot: LensSlot, request: Request, schema: z.ZodType<T>, scrub: (value: T) => T): Promise<LensResult<T>> {
    script ??= opts.script();
    const result = await execOnce(api, slot, inspectorCommand(script, slot, request, limits), limits.wallMs);
    if (result.kind === "failed") return { ok: false, refusal: result.refusal, detail: clean(result.detail) };
    const unreachable = (detail: string): LensResult<T> => ({ ok: false, refusal: "unreachable", detail: clean(detail) });
    if (result.code !== 0) return unreachable(`the inspector exited ${result.code}: ${result.stderr.trim().slice(-1_000)}`);
    let json: unknown;
    try {
      json = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      return unreachable("the inspector's reply is not JSON");
    }
    const reply = Reply.safeParse(json);
    if (!reply.success) return unreachable(`the inspector's reply does not parse: ${z.prettifyError(reply.error).slice(0, 500)}`);
    if (!reply.data.ok) return { ok: false, refusal: reply.data.refusal, detail: clean(reply.data.detail) };
    const value = schema.safeParse(reply.data.value);
    if (!value.success) return unreachable(`the inspector's view does not parse: ${z.prettifyError(value.error).slice(0, 500)}`);
    opts.onTimings?.(reply.data.timings);
    return { ok: true, value: scrub(value.data), takenAt: opts.clock() };
  }

  return {
    diff: (slot) => read(slot, { verb: "diff" }, DiffView, cleanDiff),
    tree: (slot, rev) => read(slot, { verb: "tree", rev }, TreeView, cleanTree),
    file: (slot, path, rev) => read(slot, { verb: "file", rev, path }, FileView, cleanFile),
  };
}
