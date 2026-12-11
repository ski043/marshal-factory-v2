# Board

The board on `/` shows every job as a card in its stage column and moves cards live as stages change, without a reload.

## Sub-features

- `board-columns` shows the regions `Queued`, `Triage`, `Investigating`, `Implementing`, `Verifying`, `PR · CI`, `Waiting on you` and `Merged`, each with a count. Local.
- `board-card` shows the title, repo, key, age, model spend and compute estimate ([Spend](./spend.md)), and links to the job page. Local.
- `board-evidence` shows the recipe's checks as one line on the card (`Verified at <sha> · n/n checks`, `Checks failed at <sha> · k/n checks`, `Checks did not run at <sha>`, or `Not verified at head` when the PR moved on). Local through `checks/recipe-checks.ts`, which starts the checks by hand, since no PR opens locally.
- `board-live` moves a card between columns as the agent reports stages. Local.
- `board-waiting` puts a job with an open question in `Waiting on you`. Local.
- `board-failed` adds a `Failed` region once a job has failed, and puts the job there. Local, after a stop.
- `board-archived` drops a merged or failed job once the retention task archives it, unless it still has an inbox item. The job page then shows `The job was archived and left the board.`, and after the prune only a summary card (`Its timeline was deleted on …`) with its turns and spend. Not reachable through the page locally: reconcile, which starts `retention`, is not registered, so `checks/retention.ts` calls the task function with a future `at` and settles the kept-sandbox wake by hand.

## How to get to it (user POV)

- Open `/`, or choose the `Marshal Factory` link in the header.
- Choose the `Jobs` link on a job page.

## Driving it with Playwright

Preconditions:

- Baseline from the README.

- **Columns.** `getByRole("region", { name: "Board" })` holds one region per stage name above. On an empty database each reads `0`.
- **Live move.** Keep `/` open in one page, and file a job from a second page in the same context. The card appears in `Queued`, then moves to `Implementing` and `Verifying` with no reload. The console logs `[board] <key> → <stage> receive − stage_at = <n> ms` for each move.
- **Card.** `getByRole("link", { name: "Open <title>" })` points at `/jobs/<encoded id>`, and the card shows `ski043/marshal-factory-demo` and the job key.
- **Proof.** `db.sh jobs` lists the same stage as the column that holds the card.

## Gotchas

- The live status text at the bottom of the board reads `Connecting` for a moment after a navigation. Wait for `Live` before you count on a live move.
- `PR · CI` and `Merged` stay empty locally, because no PR ever opens.
- The `Failed` region exists only while a failed job is on the board. On an empty database there are eight regions, not nine.
