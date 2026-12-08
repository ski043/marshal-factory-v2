# Jobs list

`/jobs` lists every job, newest claim first, 50 to a page. Each row shows the title (a link to the job page), the repository, the agent and model, the stage, the model spend, the compute estimate, the tokens and the last activity. Filters live in the URL query: stage group, repository, agent, model, source and a period on the last activity. Every signed-in member sees the page.

## Sub-features

- `list-order` sorts by `jobs.claimed_at`, then the job id, both descending. Local.
- `list-spend` shows the same model spend, compute estimate and tokens as the board card, read by `jobSpends`. Local for a Claude job. The tokens and not metered paths need another harness and are covered by `packages/db/src/job-list.test.ts`.
- `list-filters` reads `stage` (`active`, `waiting`, `merged`, `failed`, `archived`), `repo`, `harness`, `model` (`default` for the agent's default, or a model id), `source`, `period` (`7d`, `30d`, `month`, `custom` with `from` and `to` as UTC days). A value the page cannot read counts as unset. Local.
- `list-pages` shows `Older` while more jobs match, with the cursor in `after`, and `Newest` to go back. Not local in practice: a run rarely holds 50 jobs, so `packages/db/src/job-list.test.ts` walks the pages one job at a time.
- `list-archived` lists a job that retention archived under `Stage` `Archived` only, and with any stage it carries an `archived` badge after its stage. `Merged` and `Failed` hold the finished jobs still on the board. A pruned job is not listed. Not reachable through the page alone: `checks/retention.ts` calls the `retention` task with a future `at`, as in `board-archived` in [Board](./board.md), then reads both groups and the unfiltered list.
- `list-claimed` keeps `jobs.claimed_at`, the `job.claimed` time, which migration 0044 backfills. Local.

## How to get to it (user POV)

- Click `Jobs` in the header.
- Pick filters and click `Apply`. `Clear` goes back to every job.
- Click a title to open the job.

## Driving it with Playwright

Preconditions:

- Baseline from the README.

- **Check.** `bun .claude/skills/verify/checks/jobs-list.ts` files two jobs, waits for the first to end turn 1, opens `Jobs` from the header, and reads `getByRole("table", { name: "Jobs" })`. It asserts the order, the repository, `Claude Code · Default`, a model spend and a `~$` compute on the first job's row (`tr[data-job="<id>"]`). It then picks `Stage` `Waiting`, then `Source` `GitHub` (`No jobs match`), opens a 2020 custom range, opens unreadable parameters, and clicks the first title. It saves `01-jobs.png`, `02-waiting.png` and `03-no-match.png`.
- **Retention check.** `bun .claude/skills/verify/checks/retention.ts` files a job, stops it, runs `retention` at now plus 8 days, and finds the row under `Stage` `Archived` with `failed` and `archived`, and not under `Failed`. After a run at now plus 100 days the row is gone from `/jobs`, and the job page shows the summary with `Turns` and `Spend`. The `/spend` totals for today and `spendSummary` at a fixed now are the same before and after. It saves `01-spend-before.png`, `02-jobs-archived.png`, `03-pruned-job.png` and `04-spend-after.png`.
- **Proof.** `jobs.claimed_at` equals the `job.claimed` event's `created_at` at millisecond precision, and `db.sh rebuild-check` exits 0.

## Gotchas

- The projection writes JavaScript dates, so `claimed_at`, like `stage_at`, keeps milliseconds. Compare it with `date_trunc('milliseconds', created_at)`.
- The filter form is a plain GET form, so empty selects appear in the URL as `repo=` and the like. They read as unset.
- The last activity is the later of the last stage move and the latest turn request, start or end.
