import { describe, expect, test } from "bun:test";
import { FilesTab } from "./files";
import { lensDom } from "./test-dom";

const JOB = "dashboard:00000000-0000-4000-8000-000000000001";
const TAKEN = "2026-11-30T10:00:00.000Z";
const ok = (value: unknown) => ({ attempt: 1, ok: true, takenAt: TAKEN, value });

const fetched = lensDom((url) => {
  const rev = url.searchParams.get("rev") ?? "work";
  if (url.pathname.endsWith("/tree")) {
    return ok({
      rev,
      truncated: false,
      entries:
        rev === "work"
          ? [
              { path: "README.md", kind: "file", size: 12, changed: null },
              { path: "src/app.ts", kind: "file", size: 40, changed: "modified" },
              { path: "src/gone.ts", kind: "file", size: null, changed: "deleted" },
            ]
          : [
              { path: "README.md", kind: "file", size: 12, changed: null },
              { path: "src/gone.ts", kind: "file", size: 9, changed: null },
            ],
    });
  }
  const path = url.searchParams.get("path");
  if (rev === "work" && path === "src/gone.ts") return { attempt: 1, ok: false, refusal: "not_found", detail: "no such file" };
  return ok({ path, rev, size: 9, text: `${rev}:${path}`, truncated: false });
});

const { act, fireEvent, render, within } = await import("@testing-library/react");
const screen = () => within(document.body);
const settle = () => act(async () => {});
const reads = () => fetched.urls.map((u) => decodeURIComponent(u.slice(u.indexOf("/lens/") + 6)));

describe("FilesTab", () => {
  test("the tree reads once on open, a file reads once when chosen, and Refresh reads both again", async () => {
    render(<FilesTab job={JOB} />);
    await settle();
    expect(reads()).toEqual(["tree?rev=work"]);
    expect(screen().getByText("modified")).toBeTruthy();

    fireEvent.click(screen().getByRole("button", { name: /src\/app\.ts/ }));
    await settle();
    expect(reads()).toEqual(["tree?rev=work", "file?rev=work&path=src/app.ts"]);
    expect(screen().getByText("work:src/app.ts")).toBeTruthy();

    fireEvent.click(screen().getByRole("button", { name: /refresh/i }));
    await settle();
    expect(reads().slice(2).sort()).toEqual(["file?rev=work&path=src/app.ts", "tree?rev=work"]);
  });

  test("the base switch reads the base tree, and a deleted file opens at the base", async () => {
    render(<FilesTab job={JOB} />);
    await settle();
    fireEvent.click(screen().getByRole("button", { name: /src\/gone\.ts/ }));
    await settle();
    expect(screen().getByText(/not in the work tree/i)).toBeTruthy();

    fireEvent.click(screen().getByRole("button", { name: /open the base version/i }));
    await settle();
    expect(reads()).toContain("file?rev=base&path=src/gone.ts");
    expect(screen().getByText("base:src/gone.ts")).toBeTruthy();

    fireEvent.click(within(screen().getByRole("radiogroup", { name: "Tree revision" })).getByRole("radio", { name: "Base" }));
    await settle();
    expect(reads()).toContain("tree?rev=base");
  });
});
