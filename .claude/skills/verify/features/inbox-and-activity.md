# Inbox and activity

The Inbox lists the jobs that need a person, most urgent first: questions, PRs to review, failed jobs and failed reverts. The Activity page lists what people did, newest first, with a link to each job.

## Sub-features

- `inbox-empty` shows `Nothing needs you` when no job needs a person. Local.
- `inbox-items` lists a question, a review, a failure or a failed revert with its actions (answer, approve and merge, request changes, retry, dismiss). Render only, because local jobs never reach those states.
- `activity-filed` lists `octocat filed <title>` after a job is submitted. Local.
- `activity-actions` lists `octocat stopped <title>` and the other intents a person records. Local for any press the page accepts.

## How to get to it (user POV)

- Choose `Inbox` or `Activity` in the header.
- Choose the `Activity` tab on a job page for that job's entries.

## Driving it with Playwright

Preconditions:

- Baseline from the README, plus one job filed by the new-job recipe.

- **Empty inbox.** Open `/inbox`. `getByRole("region", { name: "Inbox items" })` reads `Nothing needs you`.
- **Activity.** Open `/activity`. `getByRole("list", { name: "Activity" })` has a listitem `octocat filed` with `getByRole("link", { name: <title> })` pointing at the job page.
- **After a stop.** Stop the job (see [Job controls](./job-controls.md)). A new first listitem reads `octocat stopped` with the same link.
- **Proof.** Every activity entry matches a stored human event: `db.sh sql "select type, payload->>'by' from events where payload ? 'by' order by seq"`.

## Gotchas

- The inbox is computed from the board's cards, not stored. An item appears only when a job's projection holds a question, an open PR or a failure.
- The Activity list is live. Wait for the entry rather than reloading.
