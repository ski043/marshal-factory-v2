# Workspace settings

The owner sets the factory-wide defaults on `/settings`: the default harness, the default model, and the most jobs that may run at once. A job whose request names no harness, such as one filed from a GitHub issue, runs on the default harness and model, and the New job form starts on them. A job past the cap waits at queued until a running one ends. Each save that changes something is one `settings.changed` fact and one row in the activity log. A member gets 404 on `/settings` and sees no Settings link.

## Sub-features

- `settings-save` writes the `settings` row and appends one `settings.changed` on the `settings:workspace` stream, naming only the changed settings as `from` and `to`. Local.
- `settings-unchanged` says `Nothing changed.` and appends nothing when the form matches the row. Local.
- `settings-refused` refuses a cap below 1 or above 50, and a model the harness does not offer, with a message, and writes nothing. Local, after removing the input's `min` so the browser lets the value through.
- `settings-new-job-preset` makes the New job form start on the default harness and model. Local.
- `settings-issue-default` files an issue's job on the default harness and model. Not verifiable locally: issues come from GitHub. `packages/sources/src/intake.test.ts` covers it.
- `settings-cap` holds a job at queued when the row's cap is reached. Covered by `packages/sources/src/intake.test.ts`; locally every turn replays the same recording, so a check would only restate that test.
- `settings-activity` lists `octocat changed the settings` with the changes as its detail. Local.
- `settings-owner-only` gives a member 404 on `/settings` and no header link. Local, with hubot signed in through an invite.

## How to get to it (user POV)

- As the owner, choose `Settings` in the header. Pick a default harness and model, type the max running jobs, and choose `Save`.
- Open `Activity` to see the change.

## Driving it with Playwright

Preconditions:

- Baseline from the README, on a fresh run: `up.sh`'s `db:migrate` creates the row as `claude`, no model, 3 jobs. `bun .claude/skills/verify/checks/settings.ts` runs every local sub-feature in about 10 s, and puts the defaults back at the end.

- **Form.** `getByRole("form", { name: "Settings" })` holds `getByRole("combobox", { name: "Default harness" })`, `getByRole("combobox", { name: "Default model" })` (its empty value is `Harness default`), `getByRole("spinbutton", { name: "Max running jobs" })` and `getByRole("button", { name: "Save" })`.
- **Result.** `Saved.` or `Nothing changed.` is a `status` span; a refusal is the form's `alert`. The Save button's spinner is an `svg` with role `status`, so read `[role=status]:not(svg)`.
- **Database.** `db.sh rows "select default_harness, default_model, max_running from settings"` and `db.sh sql "select stream_version, payload from events where stream = 'settings:workspace'"`.

## Gotchas

- The row is primary data, not a projection. `db.sh rebuild-check` does not cover it, and a replay never changes it.
- `FACTORY_MAX_RUNNING_JOBS` is read only when `db:migrate` creates the row. Changing it on a run that has a row does nothing.
- After a refused save, React resets the form to the saved values; only the message stays.
- A message from an earlier save stays until the next one finishes. Load `/settings` again before each save you read.
