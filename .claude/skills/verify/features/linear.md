# Linear connection

The owner connects Linear on `/setup/linear`: a personal API key, a default repository, and optionally the OAuth client that lets members link their Linear account. Saving starts the `connectLinear` workflow task, which checks the key, points one webhook at `/api/linear/webhook`, makes the `factory`, `factory-failed` and `Repository` labels, and marks the connection connected or failed. The page shows the state, the reason for a failure, the workspace and webhook URL, and the recent deliveries. Setup lists Connect Linear as an optional step that never counts toward the steps left.

## Sub-features

- `linear-optional-step` shows `Connect Linear` on `/setup` with an `Optional` badge, `data-state="todo"` until connected and `done` after, and never changes `data-setup-remaining`. Local.
- `linear-connect-refused` ends in `Failed` with `Linear refused the API key` when the fake rejects the key. Local.
- `linear-connect` ends in `Connected`, names the workspace and the webhook URL, creates one webhook and the three labels in the fake, stores the default repo and keeps the key sealed. Local.
- `linear-check-again` shows `Check again` while the connection is checking or failed; it restarts `connectLinear` for the saved key, which ends in `Connected` once the fake accepts it. Local.
- `linear-webhook` accepts a delivery signed with the stored secret (200, verdict `filing <issue uuid>` in Recent deliveries) and refuses one signed with another secret (401). Local. The `ingestSource` run it starts is not registered on the local workflow server; `apps/workflows/src/sources/poll-linear.test.ts` and `packages/sources/src/linear/link.test.ts` cover what it does.
- Filing, stopping, answering and the notes on the issue need a Linear workspace. Covered by the tests above and `apps/workflows/src/job/linear-notes.test.ts`, and by the owner's manual check on a real workspace.

## How to get to it (user POV)

- Open `/setup` and choose `Connect Linear`, or go to `/setup/linear`.
- Paste the API key, pick the default repository, and choose `Connect Linear` (or `Save` once a connection exists). Reload until the badge reads `Connected` or `Failed`.

## Driving it with Playwright

Preconditions:

- Baseline from the README. `bun .claude/skills/verify/checks/linear-setup.ts` runs every local sub-feature.
- `serveFakeLinear(apiKey)` from `scripts/fake-linear.ts` serves `FakeLinear` on the run's `FACTORY_LOCAL_LINEAR_API_URL`, which the local workflow server's `connectLinear` calls. Its `deliver(payload)` posts a delivery signed with the webhook secret `connectLinear` gave it.

Steps:

- `page.locator('[data-step="linear"]')` on `/setup`; its `Connect Linear` link opens `/setup/linear`.
- `getByLabel("API key")`, `getByLabel("Default repository")`, then `getByRole("button", { name: "Connect Linear" })`. Wait for `getByRole("status")`, then reload until `[data-linear-state]` reads `connected` or `failed`.
- `[data-linear-failure]` holds the failure reason, and `getByRole("button", { name: "Check again" })` restarts the check; `[data-linear-organization]` the workspace and webhook URL; `getByRole("list", { name: "Recent Linear deliveries" })` the verdicts.
- Pair with `db.sh rows "select state, config from source_connections where source = 'linear'"`.

## Gotchas

- The page never reads the API key back. Leave it blank to change only the default repository; a new OAuth client needs the key again.
- `connectLinear` keeps the stored webhook secret, so a delivery signed before a save still verifies after it.
- A run started before this checkout added `FACTORY_LOCAL_LINEAR_API_URL` to `up.sh` has no fake Linear address; restart it.
