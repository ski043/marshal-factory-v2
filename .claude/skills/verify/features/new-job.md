# New job and live timeline

The owner describes a change on `/` and starts a job. The browser lands on the job page, which streams every stored event of the job as a timeline row while the agent works, and survives reloads and dropped connections without losing or repeating a row.

## Sub-features

- `job-submit` creates a job from the form and opens its page. Local.
- `job-header` shows the title, stage, run state, cost, harness, model, repo and the live status. Local.
- `job-timeline` streams rows (`Queued`, `Turn 1 requested`, `Turn 1 started in sandbox …`, tool calls, stage reports, `PR requested: …`, the agent's message, `Turn 1 ended: done · $…`). Local.
- `job-reload` keeps every row after a reload mid-turn and adds no duplicate. Local.
- `job-reconnect` shows `Reconnecting`, then `Live`, after the network drops under the open stream. Local.
- `job-pr` turns `PR requested` into a pushed branch and an open PR. Render only. Locally `openPr` settles as `failed: scratch_workspace`, and the job moves to `waiting` with a question.

## How to get to it (user POV)

- Fill `Task` on `/` and choose `Start job`.
- Press ⌘ Enter in the `Task` textbox.
- Open a card on the board (`Open <title>` link) to reach an existing job's page.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/new-job.ts` runs the whole recipe below.

- **Submit.** Fill `getByRole("textbox", { name: "Task" })` and click `getByRole("button", { name: "Start job" })`. The URL becomes `/jobs/dashboard%3A<uuid>` within a second. The `Harness` combobox defaults to `Claude Code`, and `Model` defaults to `Default`.
- **Header.** `getByRole("heading", { level: 1, name: <task> })` appears with the stage text and `Live`.
- **Stream.** In `getByRole("list", { name: "Timeline" })`, `Turn 1 started` appears within 30 s, then the fixture's rows, then `Turn 1 ended: done · $0.0000`. The stage text moves to `implementing`, then `verifying`.
- **Reload.** Reload after `Turn 1 started`. The rows come back, and new rows keep arriving.
- **Reconnect.** Call `context.setOffline(true)` for a few seconds mid-turn, then `false`. The page shows `Reconnecting`, then `Live`, and the final row count matches a page that never went offline.
- **Proof.** `db.sh job <id>` lists the events. `db.sh cursors <id>` prints nothing. The timeline has one row per displayed event and no row repeats.

## Gotchas

- The local agent is a recording. Every job gets the same rows (`hello.txt`, `report_stage`, `request_pr`) whatever the task says. Prove the pipeline, not the agent's answer.
- After the turn, the local job moves to `waiting`, because the scratch workspace has no GitHub base to open a PR from. See [Inbox and activity](./inbox-and-activity.md) for the question it asks.
- A `job.stage_changed` with cause `report` moves the header and adds no row. Count rows against displayed event types, not against every event.
- `window.__factoryFeedLag` holds the per-event feed latency in every build. Read it with `page.evaluate` when a change could slow the stream.
