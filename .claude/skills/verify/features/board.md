# Board

The board on `/` shows every job as a card in its stage column and moves cards live as stages change, without a reload.

## Sub-features

- `board-columns` shows the regions `Queued`, `Triage`, `Investigating`, `Implementing`, `Verifying`, `PR · CI`, `Waiting on you` and `Merged`, each with a count. Local.
- `board-card` shows the title, repo, key, age and cost, and links to the job page. Local.
- `board-live` moves a card between columns as the agent reports stages. Local.
- `board-stopping` marks a card whose stop was requested. Local (the mark only; the job never ends locally).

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
- `PR · CI`, `Waiting on you` and `Merged` stay empty locally. They need a PR, a question or a merge, and the default fixture produces none of these.
