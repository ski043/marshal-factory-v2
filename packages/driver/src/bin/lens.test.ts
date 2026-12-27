import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { BUILD_SCRIPT, LENS } from "../../scripts/build";
import { collectChanges } from "./changes";
import { type InspectLimits, inspect, type InspectReply } from "./lens";

const LIMITS: InspectLimits = { files: 200, diffBytes: 512 * 1_024, fileDiffBytes: 64 * 1_024, fileBytes: 256 * 1_024, treeEntries: 5_000 };
const IDENTITY = ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"];

let parent = "";
let dist = "";
beforeAll(() => {
  parent = mkdtempSync(`${tmpdir()}/lens-test-`);
  dist = `${parent}/dist`;
  const build = spawnSync("bun", [BUILD_SCRIPT, dist], { stdio: ["ignore", "ignore", "pipe"] });
  if (build.status !== 0) throw new Error(`building the inspector failed: ${build.stderr.toString()}`);
});
afterAll(() => rmSync(parent, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", [...IDENTITY, ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

let counter = 0;
function workspace(files: Record<string, string> = { "a.txt": "one\ntwo\nthree\n", "b.txt": "bee\n", "src/c.ts": "export const c = 1;\n" }) {
  const dir = `${parent}/ws-${counter++}`;
  mkdirSync(dir);
  git(dir, "init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(`${dir}/${path}`.replace(/\/[^/]*$/, ""), { recursive: true });
    writeFileSync(`${dir}/${path}`, text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

function edit(dir: string) {
  writeFileSync(`${dir}/a.txt`, "one\n2\nthree\n");
  rmSync(`${dir}/b.txt`);
  writeFileSync(`${dir}/new.txt`, "fresh\nlines\n");
}

function fingerprint(dir: string): string {
  const hash = createHash("sha256");
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = `${at}/${name}`;
      const stat = statSync(path);
      hash.update(`${path}\0${stat.mode}\0${stat.mtimeMs}\0`);
      if (stat.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(`${dir}/.git`);
  return hash.digest("hex");
}

const ok = (reply: InspectReply) => {
  if (!reply.ok) throw new Error(`refused: ${reply.refusal} ${reply.detail}`);
  return reply.value as Record<string, unknown>;
};

type ShownFile = { path: string; status: string; hunks: { header: string; lines: { kind: string; text: string }[] }[]; notices: { reason: string; detail: string }[] };
const filesOf = (reply: InspectReply) => ok(reply).files as ShownFile[];
const summary = (files: ShownFile[]) => files.map((file) => [file.path, file.status, file.hunks.flatMap((hunk) => hunk.lines.map((line) => `${line.kind}:${line.text}`)), file.notices.map((notice) => notice.reason)]);

describe("the inspector", () => {
  test("diff includes untracked files and equals git diff of a throwaway clone", () => {
    const { dir, base } = workspace();
    edit(dir);
    const view = ok(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null));
    expect(view).toMatchObject({ base, omitted: 0, truncated: false });
    const files = view.files as { path: string; status: string; additions: number; deletions: number; hunks: { header: string; lines: { kind: string; text: string }[] }[] }[];
    expect(files.map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([
      ["a.txt", "modified", 1, 1],
      ["b.txt", "deleted", 0, 1],
      ["new.txt", "added", 2, 0],
    ]);

    const clone = `${parent}/clone-${counter++}`;
    git(parent, "clone", "-q", dir, clone);
    edit(clone);
    git(clone, "add", "-A");
    const expected = git(clone, "diff", "--cached", "--no-color", "--no-renames", base);
    const rendered = files
      .flatMap((file) => file.hunks.flatMap((hunk) => [hunk.header, ...hunk.lines.map((line) => `${{ add: "+", del: "-", ctx: " " }[line.kind]}${line.text}`)]))
      .join("\n");
    const hunkLines = expected.split("\n").filter((line) => /^(@@|[+ -])/.test(line) && !/^(\+\+\+|---) /.test(line));
    expect(rendered).toBe(hunkLines.join("\n"));
  });

  test("the agent's .git is byte-identical after diff, tree and file", () => {
    const { dir, base } = workspace();
    edit(dir);
    const before = fingerprint(dir);
    inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null);
    inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null);
    inspect({ verb: "tree", workspace: dir, base, rev: "base", limits: LIMITS }, null);
    inspect({ verb: "file", workspace: dir, base, rev: "work", path: "new.txt", limits: LIMITS }, null);
    inspect({ verb: "file", workspace: dir, base, rev: "base", path: "b.txt", limits: LIMITS }, null);
    expect(fingerprint(dir)).toBe(before);
  });

  test("the agent's .git is byte-identical after reads of a packed repository that holds an empty blob", () => {
    const { dir, base } = workspace({ "a.txt": "one\n", "b.txt": "bee\n", ".gitkeep": "", "src/c.ts": "c\n" });
    git(dir, "gc", "-q");
    edit(dir);
    writeFileSync(`${dir}/also-new.txt`, "more\n");
    const before = fingerprint(dir);
    ok(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null));
    ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null));
    expect(fingerprint(dir)).toBe(before);
  });

  test("changes.ts's recipe writes into the agent's .git, which the inspector's does not", () => {
    const { dir, base } = workspace();
    edit(dir);
    const before = fingerprint(dir);
    collectChanges(dir, null, base, { maxFiles: 100, maxBytes: 1_000_000, maxFileBytes: 1_000_000 });
    expect(fingerprint(dir), "a loose object for new.txt").not.toBe(before);
  });

  test("tree lists the work tree with changes and the base tree as committed", () => {
    const { dir, base } = workspace();
    edit(dir);
    symlinkSync("a.txt", `${dir}/link`);
    const work = ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null));
    expect(work).toEqual({
      rev: "work",
      truncated: false,
      entries: [
        { path: "a.txt", kind: "file", size: 12, changed: "modified" },
        { path: "b.txt", kind: "file", size: null, changed: "deleted" },
        { path: "link", kind: "link", size: 5, changed: "added" },
        { path: "new.txt", kind: "file", size: 12, changed: "added" },
        { path: "src/c.ts", kind: "file", size: 20, changed: null },
      ],
    });
    const baseTree = ok(inspect({ verb: "tree", workspace: dir, base, rev: "base", limits: LIMITS }, null));
    expect((baseTree.entries as { path: string }[]).map((entry) => entry.path)).toEqual(["a.txt", "b.txt", "src/c.ts"]);
    expect(ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: { ...LIMITS, treeEntries: 2 } }, null))).toMatchObject({ truncated: true, entries: [{ path: "a.txt" }, { path: "b.txt" }] });
  });

  test("file reads the work tree and the base revision", () => {
    const { dir, base } = workspace();
    edit(dir);
    expect(ok(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "a.txt", limits: LIMITS }, null))).toEqual({ path: "a.txt", rev: "work", size: 12, text: "one\n2\nthree\n", truncated: false });
    expect(ok(inspect({ verb: "file", workspace: dir, base, rev: "base", path: "a.txt", limits: LIMITS }, null))).toEqual({ path: "a.txt", rev: "base", size: 14, text: "one\ntwo\nthree\n", truncated: false });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "b.txt", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "not_found" });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "base", path: "new.txt", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "not_found" });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "src", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "not_a_file" });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "base", path: "src", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "not_a_file" });
  });

  test("a symlink out of the workspace is outside_workspace", () => {
    const { dir, base } = workspace();
    const secret = `${parent}/secret-${counter++}`;
    writeFileSync(secret, "do not show\n");
    symlinkSync(secret, `${dir}/escape`);
    mkdirSync(`${parent}/outside-${counter}`);
    symlinkSync(`${parent}/outside-${counter}`, `${dir}/dir-escape`);
    writeFileSync(`${parent}/outside-${counter}/x.txt`, "x\n");
    for (const path of ["escape", "dir-escape/x.txt", "../secret", "/etc/passwd"]) {
      expect(inspect({ verb: "file", workspace: dir, base, rev: "work", path, limits: LIMITS }, null), path).toMatchObject({ ok: false, refusal: "outside_workspace" });
    }
  });

  test("a file over 256 KiB is truncated and a NUL file is binary", () => {
    const { dir, base } = workspace({ "big.txt": "x".repeat(300 * 1_024), "blob.bin": "abc\0def" });
    expect(ok(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "big.txt", limits: LIMITS }, null))).toMatchObject({ size: 300 * 1_024, truncated: true, text: "x".repeat(256 * 1_024) });
    expect(ok(inspect({ verb: "file", workspace: dir, base, rev: "base", path: "big.txt", limits: LIMITS }, null))).toMatchObject({ size: 300 * 1_024, truncated: true, text: "x".repeat(256 * 1_024) });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "blob.bin", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "binary" });
    expect(inspect({ verb: "file", workspace: dir, base, rev: "base", path: "blob.bin", limits: LIMITS }, null)).toMatchObject({ ok: false, refusal: "binary" });
    writeFileSync(`${dir}/blob.bin`, "abc\0xyz");
    const view = ok(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null));
    expect(view.files).toEqual([{ path: "blob.bin", status: "modified", binary: true, additions: 0, deletions: 0, hunks: [], notices: [] }]);
  });

  test("a diff over its limits is cut and says so", () => {
    const { dir, base } = workspace({ "a.txt": "a\n" });
    for (let i = 0; i < 5; i++) writeFileSync(`${dir}/n${i}.txt`, `${"line\n".repeat(100)}`);
    const few = ok(inspect({ verb: "diff", workspace: dir, base, limits: { ...LIMITS, files: 2 } }, null));
    expect(few).toMatchObject({ omitted: 3, truncated: false });
    expect((few.files as unknown[]).length).toBe(2);
    const cut = ok(inspect({ verb: "diff", workspace: dir, base, limits: { ...LIMITS, fileDiffBytes: 100 } }, null));
    expect(cut.truncated).toBe(true);
    expect((cut.files as { additions: number; hunks: { lines: unknown[] }[] }[])[0]).toMatchObject({ additions: 100 });
    expect((cut.files as { hunks: { lines: unknown[] }[] }[])[0]!.hunks[0]!.lines.length).toBeLessThan(100);
  });

  test("a new file is cut only past fileDiffBytes, and a cut new file says so", () => {
    const { dir, base } = workspace({ "a.txt": "a\n" });
    writeFileSync(`${dir}/short-lines.txt`, "a\n".repeat(100));
    const whole = ok(inspect({ verb: "diff", workspace: dir, base, limits: { ...LIMITS, fileDiffBytes: 250 } }, null));
    expect(whole.truncated).toBe(false);
    expect((whole.files as { hunks: { lines: unknown[] }[] }[])[0]!.hunks[0]!.lines.length).toBe(100);
    const cut = ok(inspect({ verb: "diff", workspace: dir, base, limits: { ...LIMITS, fileDiffBytes: 150 } }, null));
    expect(cut.truncated).toBe(true);
    expect((cut.files as { additions: number; hunks: { lines: unknown[] }[] }[])[0]).toMatchObject({ additions: 100 });
  });

  test("a file that became a symlink shows under its own path, and the files after it still show", () => {
    const { dir, base } = workspace({ a: "aaa\n", b: "bbb\n", c: "ccc\n" });
    unlinkSync(`${dir}/a`);
    symlinkSync("target", `${dir}/a`);
    writeFileSync(`${dir}/b`, "B\n");
    writeFileSync(`${dir}/c`, "C\n");
    expect(summary(filesOf(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null)))).toEqual([
      ["a", "modified", ["del:aaa", "add:target"], ["type_changed"]],
      ["b", "modified", ["del:bbb", "add:B"], []],
      ["c", "modified", ["del:ccc", "add:C"], []],
    ]);
  });

  test("paths git quotes in a patch header keep their own hunks", () => {
    const names = ['q"uote', "sp ace", "tab\tname", "zz"];
    const { dir, base } = workspace(Object.fromEntries(names.map((name) => [name, `${name} before\n`])));
    for (const name of names) writeFileSync(`${dir}/${name}`, `${name} after\n`);
    expect(summary(filesOf(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null)))).toEqual(names.map((name) => [name, "modified", [`del:${name} before`, `add:${name} after`], []]));
  });

  test("an untracked nested repository is a notice in the diff and a dir in the tree, and the rest still shows", () => {
    const { dir, base } = workspace({ a: "a\n" });
    mkdirSync(`${dir}/vendor/lib`, { recursive: true });
    git(`${dir}/vendor/lib`, "init", "-q");
    writeFileSync(`${dir}/vendor/lib/x.txt`, "x\n");
    writeFileSync(`${dir}/a`, "A\n");
    writeFileSync(`${dir}/z.txt`, "z\n");
    expect(summary(filesOf(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null)))).toEqual([
      ["a", "modified", ["del:a", "add:A"], []],
      ["vendor/lib/", "added", [], ["not_a_file"]],
      ["z.txt", "added", ["add:z"], []],
    ]);
    expect(ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null)).entries).toContainEqual({ path: "vendor/lib/", kind: "dir", size: null, changed: "added" });
  });

  test("unreadable, unstattable and non-regular paths are notices, and the rest of the diff still shows", () => {
    const { dir, base } = workspace({ "locked-tracked": "t\n", "fifo-tracked": "f\n", b: "bee\n", gone: "g\n" });
    rmSync(`${dir}/gone`);
    writeFileSync(`${dir}/locked-tracked`, "changed\n");
    chmodSync(`${dir}/locked-tracked`, 0);
    rmSync(`${dir}/fifo-tracked`);
    spawnSync("mkfifo", [`${dir}/fifo-tracked`]);
    writeFileSync(`${dir}/locked-new`, "secret\n");
    chmodSync(`${dir}/locked-new`, 0);
    mkdirSync(`${dir}/closed`);
    writeFileSync(`${dir}/closed/inside`, "x\n");
    chmodSync(`${dir}/closed`, 0o644);
    writeFileSync(`${dir}/b`, "B\n");
    try {
      expect(summary(filesOf(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null)))).toEqual([
        ["b", "modified", ["del:bee", "add:B"], []],
        ["closed/inside", "added", [], ["unreadable"]],
        ["fifo-tracked", "modified", [], ["unreadable"]],
        ["gone", "deleted", ["del:g"], []],
        ["locked-new", "added", [], ["unreadable"]],
        ["locked-tracked", "modified", [], ["unreadable"]],
      ]);
      expect(ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null)).truncated).toBe(false);
    } finally {
      chmodSync(`${dir}/closed`, 0o755);
    }
  });

  test("a patch past diffBytes is cut, and each file it cut says so", () => {
    const { dir, base } = workspace({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    writeFileSync(`${dir}/a.txt`, "x".repeat(800) + "\n");
    writeFileSync(`${dir}/b.txt`, "y".repeat(800) + "\n");
    writeFileSync(`${dir}/c.txt`, "z".repeat(800) + "\n");
    const view = ok(inspect({ verb: "diff", workspace: dir, base, limits: { ...LIMITS, diffBytes: 1_000 } }, null));
    expect(view.truncated).toBe(true);
    const files = view.files as ShownFile[];
    expect(files.map((file) => [file.path, file.notices.map((notice) => notice.reason)])).toEqual([
      ["a.txt", []],
      ["b.txt", ["cut"]],
      ["c.txt", ["cut"]],
    ]);
    expect(files[2]!.notices[0]!.detail).toContain("KiB");
  });

  test("head runs as the agent with PATH and nothing else from the inspector's environment", () => {
    const { dir, base } = workspace({ "a.txt": "a\n" });
    const bin = `${parent}/fake-head-${counter++}`;
    mkdirSync(bin);
    writeFileSync(`${bin}/head`, "#!/bin/sh\nenv | cut -d= -f1 | sort\n", { mode: 0o755 });
    const saved = { PATH: process.env.PATH, LENS_PROBE_SECRET: process.env.LENS_PROBE_SECRET };
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.LENS_PROBE_SECRET = "leaked";
    try {
      const text = String(ok(inspect({ verb: "file", workspace: dir, base, rev: "work", path: "a.txt", limits: LIMITS }, null)).text);
      const shellSets = ["PWD", "SHLVL", "_"];
      expect(text.split("\n").filter((name) => name && !shellSets.includes(name))).toEqual(["PATH"]);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.LENS_PROBE_SECRET === undefined) delete process.env.LENS_PROBE_SECRET;
    }
  });

  test("a hostile repo config and hook are not run", () => {
    const { dir, base } = workspace();
    const marker = `${parent}/pwned-${counter++}`;
    writeFileSync(
      `${dir}/.git/config`,
      `${readFileSync(`${dir}/.git/config`, "utf8")}[core]\n\tfsmonitor = "touch ${marker}"\n\thooksPath = hooks\n[diff]\n\texternal = "touch ${marker}"\n[filter "evil"]\n\tclean = "touch ${marker}"\n`,
    );
    mkdirSync(`${dir}/hooks`);
    for (const hook of ["pre-commit", "post-index-change", "fsmonitor-watchman"]) writeFileSync(`${dir}/hooks/${hook}`, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    writeFileSync(`${dir}/.gitattributes`, "* filter=evil diff=evil\n");
    edit(dir);
    ok(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null));
    ok(inspect({ verb: "tree", workspace: dir, base, rev: "work", limits: LIMITS }, null));
    expect(existsSync(marker)).toBe(false);
  });

  test("an inspect still reads the work tree when the process umask hides the scratch modes", () => {
    const { dir, base } = workspace();
    edit(dir);
    const run = spawnSync(
      "bun",
      [
        "-e",
        `process.umask(0o077);
const { inspect } = await import(${JSON.stringify(`${import.meta.dir}/lens.ts`)});
const reply = inspect({ verb: "diff", workspace: ${JSON.stringify(dir)}, base: ${JSON.stringify(base)}, limits: ${JSON.stringify(LIMITS)} }, null);
if (!reply.ok) { console.error(JSON.stringify(reply)); process.exit(1); }`,
      ],
      { encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
  });

  test("an inspect removes a stale factory-lens directory left by an earlier read", () => {
    const stale = `${tmpdir()}/factory-lens-stale-${counter++}`;
    mkdirSync(stale);
    const old = new Date(Date.now() - 120_000);
    utimesSync(stale, old, old);
    const { dir, base } = workspace();
    ok(inspect({ verb: "diff", workspace: dir, base, limits: LIMITS }, null));
    expect(existsSync(stale)).toBe(false);
  });

  test("the built lens.mjs runs inline from stdin and answers one JSON line", () => {
    const { dir, base } = workspace();
    edit(dir);
    const script = readFileSync(`${dist}/${LENS.name}`, "utf8");
    const run = spawnSync("node", ["--input-type=module", "-", JSON.stringify({ verb: "diff", workspace: dir, base, limits: LIMITS })], {
      input: script,
      env: { ...process.env, FACTORY_AGENT_USER: "" },
    });
    expect(run.stderr.toString()).toBe("");
    const reply = JSON.parse(run.stdout.toString()) as InspectReply;
    expect(reply).toMatchObject({ ok: true, value: { base, omitted: 0 } });
  });
});
