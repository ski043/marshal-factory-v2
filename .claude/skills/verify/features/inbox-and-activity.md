# Inbox and activity

The Inbox lists the jobs that need a person, most urgent first: questions, PRs to review, failed jobs and failed reverts. The Activity page lists what people did, newest first, with a link to each job.

## Sub-features

- `inbox-empty` shows `Nothing needs you` when no job needs a person. Local.
- `inbox-question` lists the factory's question with `Your answer` and `Send answer`. Local: every local job asks one after turn 1, because its PR cannot open.
- `inbox-answer` starts a follow-up turn that resumes the agent's session. Local.
- `inbox-failed` lists a failed job with its reason, `Dismiss` and `Retry job`. Local, after a stop. A job whose repository setup failed reads `The repository's setup failed: <step> (exit <code>).` Local, through `checks/recipe-setup.ts`.
- `inbox-review` lists a PR to review with approve and request changes, and `inbox-revert` lists a failed revert. Render only, because local jobs never open a PR.
- `activity-filed` lists `octocat filed <title>` after a job is submitted. Local.
- `activity-actions` lists `octocat stopped <title>` and the other intents a person records. Local for any press the page accepts.

## How to get to it (user POV)

- Choose `Inbox` or `Activity` in the header.
- Choose the `Activity` tab on a job page for that job's entries.

## Driving it with Playwright

Preconditions:

- Baseline from the README, plus one job filed by the new-job recipe.

- **Empty inbox.** Before any job finishes a turn, open `/inbox`. `getByRole("region", { name: "Inbox items" })` reads `Nothing needs you`.
- **Question.** After turn 1 ends, `getByRole("region", { name: "Question" })` appears inside the item, which starts with `Question` and a link to the job. Its text starts with `No PR: the turn ran in a scratch workspace`.
- **Answer.** Fill `getByRole("textbox", { name: "Your answer" })` and click `Send answer`. The job page shows `Turn 2 started`, then `Resumed session <id>.`, and the item leaves the Inbox.
- **Failed.** After a stop, the item starts with `Failed`, reads `Stopped.`, and holds `Dismiss` and a `Retry job` form.
- **Activity.** Open `/activity`. `getByRole("list", { name: "Activity" })` has a listitem `octocat filed` with `getByRole("link", { name: <title> })` pointing at the job page.
- **After a stop.** Stop the job (see [Job controls](./job-controls.md)). A new first listitem reads `octocat stopped` with the same link.
- **Proof.** Every activity entry matches a stored human event: `db.sh sql "select type, payload->>'by' from events where payload ? 'by' order by seq"`.

## Gotchas

- Every local job asks the same question. Scope to your job's item: `getByRole("listitem").filter({ has: getByRole("link", { name: <title> }) })`.
- The inbox is computed from the board's cards, not stored. An item appears only when a job's projection holds a question, an open PR or a failure.
- The Activity list is live. Wait for the entry rather than reloading.
