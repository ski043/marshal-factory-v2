import { describe, expect, jest, test } from "bun:test";
import { DiffTab } from "./diff";
import { lensDom } from "./test-dom";

const JOB = "dashboard:00000000-0000-4000-8000-000000000001";
const BASE = "a".repeat(40);
const TAKEN = "2026-11-30T10:00:00.000Z";
const PR = { number: 7, url: "https://github.com/acme/web/pull/7" };

const HOSTILE = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
const diff = {
  attempt: 1,
  ok: true,
  takenAt: TAKEN,
  value: {
    base: BASE,
    omitted: 0,
    truncated: false,
    files: [
      {
        path: "src/app.ts",
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 1,
        hunks: [{ header: "@@ -1,2 +1,2 @@", lines: [{ kind: "ctx", text: "const a = 1;" }, { kind: "del", text: "old line" }, { kind: "add", text: HOSTILE }] }],
        notices: [],
      },
    ],
  },
};

let answer: unknown = diff;
const fetched = lensDom(() => answer);

const { act, fireEvent, render, within } = await import("@testing-library/react");
const screen = () => within(document.body);

const settle = () => act(async () => {});

describe("DiffTab", () => {
  test("the tab reads once on open and once per Refresh press, and never on a feed event or a timer", async () => {
    jest.useFakeTimers();
    try {
      answer = diff;
      const view = render(<DiffTab job={JOB} pr={null} />);
      await settle();
      expect(fetched.urls).toEqual([`/api/jobs/${encodeURIComponent(JOB)}/lens/diff`]);

      view.rerender(<DiffTab job={JOB} pr={PR} />);
      await settle();
      expect(fetched.urls.length, "a feed event re-renders the tab with a new view and reads nothing").toBe(1);

      await act(async () => {
        jest.advanceTimersByTime(20 * 60_000);
      });
      expect(fetched.urls.length, "twenty idle minutes read nothing").toBe(1);

      fireEvent.click(screen().getByRole("button", { name: /refresh/i }));
      await settle();
      expect(fetched.urls.length).toBe(2);
      fireEvent.click(screen().getByRole("button", { name: /refresh/i }));
      await settle();
      expect(fetched.urls.length).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a timeout shows the waking message with Refresh, and expired shows the PR link", async () => {
    answer = { attempt: 1, ok: false, refusal: "timeout", detail: "the sandbox did not answer within 30000 ms" };
    const waking = render(<DiffTab job={JOB} pr={PR} />);
    await settle();
    expect(screen().getByText("The sandbox is waking. Press Refresh.")).toBeTruthy();
    fireEvent.click(screen().getByRole("button", { name: /refresh/i }));
    await settle();
    expect(fetched.urls.length).toBe(2);
    waking.unmount();

    answer = { attempt: 1, ok: false, refusal: "expired", detail: "the sandbox is gone (404)" };
    render(<DiffTab job={JOB} pr={PR} />);
    await settle();
    expect(screen().getByText(/sandbox has expired/i)).toBeTruthy();
    expect(screen().getByRole("link", { name: /PR #7/ }).getAttribute("href")).toBe(PR.url);
  });

  test("sandbox text is rendered as text children under the untrusted label", async () => {
    answer = diff;
    const { container } = render(<DiffTab job={JOB} pr={null} />);
    await settle();
    const untrusted = screen().getByRole("region", { name: "Sandbox output, untrusted" });
    expect(within(untrusted).getByText("src/app.ts")).toBeTruthy();
    expect(untrusted.textContent).toContain(HOSTILE);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
  });

  test("a response whose body fails mid-read shows the network message with Refresh, not a spinner", async () => {
    answer = new Response(new ReadableStream({ start: (controller) => controller.error(new Error("connection reset")) }), { status: 200 });
    render(<DiffTab job={JOB} pr={null} />);
    await settle();
    expect(screen().getByText("The request did not finish")).toBeTruthy();
    expect(screen().getByRole("button", { name: /refresh/i })).toBeTruthy();
  });

  test("a file's notices show beside its hunks, and a file with only notices does not claim it has no text changes", async () => {
    const file = diff.value.files[0]!;
    answer = {
      ...diff,
      value: {
        ...diff.value,
        files: [
          { ...file, path: "bin/run", notices: [{ reason: "type_changed", detail: "a file became a symlink" }] },
          { ...file, path: "secrets.env", additions: 0, deletions: 0, hunks: [], notices: [{ reason: "unreadable", detail: "the agent's user cannot read it as a file, so its change is unknown" }] },
          { ...file, path: "vendor/lib/", status: "added", additions: 0, deletions: 0, hunks: [], notices: [{ reason: "not_a_file", detail: "an untracked directory with its own git repository; its files are not listed" }] },
          { ...file, path: "big.json", notices: [{ reason: "cut", detail: "this file's diff passed 256 KiB; the rest is not shown" }] },
        ],
      },
    };
    render(<DiffTab job={JOB} pr={null} />);
    await settle();
    const untrusted = screen().getByRole("region", { name: "Sandbox output, untrusted" });
    expect(untrusted.textContent).toContain("Type changed: a file became a symlink");
    expect(untrusted.textContent).toContain(HOSTILE);
    expect(untrusted.textContent).toContain("Unreadable: the agent's user cannot read it as a file, so its change is unknown");
    expect(untrusted.textContent).toContain("Not a file: an untracked directory with its own git repository; its files are not listed");
    expect(untrusted.textContent).toContain("Cut: this file's diff passed 256 KiB; the rest is not shown");
    expect(screen().queryByText("No text changes to show."), "a file with notices explains itself").toBeNull();
  });

  test("a diff with no files says the work tree equals the base", async () => {
    answer = { ...diff, value: { ...diff.value, files: [] } };
    render(<DiffTab job={JOB} pr={null} />);
    await settle();
    expect(screen().getByText(/No changes against the base/)).toBeTruthy();
    expect(screen().getByText(BASE.slice(0, 7))).toBeTruthy();
  });
});
