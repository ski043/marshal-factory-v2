# Base snapshot

The dashboard home shows a `Base sandbox snapshot` card above the job form. It reads the newest `base_snapshots` row and the rows for that row's provision hash and group, and shows one of five states: not started, building since a time, failed while reconcile still retries, failed after 3 builds in a row with a `Build again` button, or ready since a time. Jobs and subscription sign-ins fail until the snapshot is ready.

## Sub-features

- `base-card` shows the state as the card's `data-base-snapshot` attribute (`not_started`, `building`, `failed`, `exhausted`, `ready`) and as a badge. Local, with seeded rows.
- `base-again` starts `buildBaseSnapshot` from the `Build again` button when reconcile stopped retrying. Local only for the refusal path: the local workflows server lacks the task, so the page reads `The build could not start. Try again.`. The started path is Render only.
- `base-reconcile` starts the build from the minute tick. Render only, because the local workflows server does not register `reconcile` or `buildBaseSnapshot`.

## How to get to it (user POV)

- Open the dashboard home, `/`.

## Driving it with Playwright

Preconditions:

- Baseline from the README.
- The local factory seeds a `ready` row the first time any task runs, so drive the card before you start a job, or delete the rows first.

- **Not started.** With an empty `base_snapshots` table, open `/`. The card reads `Not started`.
- **Other states.** Insert rows with `createDatabase(DATABASE_URL)` and `schema.baseSnapshots` from a script under `.verify/current/`, because `db.sh` is read-only. A `building` row needs `lease_owner` and `heartbeat_at`, a `failed` row needs `error` and `finished_at`, and a `ready` row needs `snapshot_id` and `finished_at`. Reload `/` after each insert and read `[data-base-snapshot]`.
- **Build again.** With 3 `failed` rows for one hash and group, click the `Build again` button. The URL gains `?base=not_started` locally, and `logs/workflows.log` shows `Task Not found: local/buildBaseSnapshot`.

## Gotchas

- The dashboard cannot hash `base.sh`, so the card describes the newest row's provision. After a deploy that changes `base.sh`, it shows the old provision until reconcile starts the new build, within a minute.
- Seeding rows breaks the README rule that a proof takes the owner's path. Report the card states as proven from seeded rows, and the reconcile start as not verified locally.
