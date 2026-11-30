import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { type JobTab, jobTabOf } from "./job-tab";
import { JobTabs } from "./tabs";
import { lensDom } from "./test-dom";

const JOB = "dashboard:00000000-0000-4000-8000-000000000001";
const fetched = lensDom(() => ({ attempt: 1, ok: true, takenAt: "2026-11-30T10:00:00.000Z", value: { base: "a".repeat(40), omitted: 0, truncated: false, files: [] } }));

const { act, fireEvent, render, within } = await import("@testing-library/react");
const screen = () => within(document.body);
const settle = () => act(async () => {});

function Page({ initial }: { initial: JobTab }) {
  const [tab, setTab] = useState(initial);
  return (
    <JobTabs
      job={JOB}
      pr={null}
      tab={tab}
      onTab={setTab}
      timeline={<ol aria-label="Timeline" />}
      command={<textarea aria-label="Command draft" />}
      activity={<p>Activity rows</p>}
    />
  );
}

const open = async (name: string) => {
  fireEvent.click(screen().getByRole("tab", { name }));
  await settle();
};

describe("JobTabs", () => {
  test("the page has five tabs in order, and ?tab= opens Command and Activity", () => {
    expect(jobTabOf("command")).toBe("command");
    expect(jobTabOf("activity")).toBe("activity");
    expect(jobTabOf("nope")).toBe("timeline");
    render(<Page initial="activity" />);
    expect(screen().getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Timeline", "Diff", "Files", "Command", "Activity"]);
    expect(screen().getByText("Activity rows")).toBeTruthy();
  });

  test("Command and Activity read nothing from the sandbox, and Diff reads once when opened", async () => {
    render(<Page initial="timeline" />);
    await open("Command");
    await open("Activity");
    expect(fetched.urls).toEqual([]);
    await open("Diff");
    expect(fetched.urls).toEqual([`/api/jobs/${encodeURIComponent(JOB)}/lens/diff`]);
  });

  test("a command typed but not run survives a visit to another tab", async () => {
    render(<Page initial="command" />);
    fireEvent.change(screen().getByLabelText("Command draft"), { target: { value: "git status" } });
    await open("Activity");
    await open("Command");
    expect((screen().getByLabelText("Command draft") as HTMLTextAreaElement).value).toBe("git status");
  });
});
