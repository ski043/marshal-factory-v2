# Software Factory verification map

This directory is the maintained source for verifying the dashboard's user-facing behavior. Read this index before you drive the app, then use the matching feature file as the recipe.

## Baseline preconditions

- A run is up: `.claude/skills/verify/scripts/up.sh` printed `verify: up`, and `doctor.sh` exits 0 with no `WARN` line.
- The browser is signed in as the owner `octocat` through `openDashboard(check)` from `scripts/drive.ts`.
- The database starts empty apart from the owner. Each check files its own job, with a unique task text such as `verify <check> <ISO time>`.
- Drive only a run that `up.sh` started in this checkout.

## Driving conventions

- Navigate with paths relative to `VERIFY_BASE_URL`. Encode job ids with `encodeURIComponent`, because they contain a colon.
- Use roles and accessible names, as each feature file lists them. Run `bun .claude/skills/verify/scripts/drive.ts <path>` to read the live ARIA tree when a name has changed.
- Wait on visible text or a role, not on a fixed delay. A turn on the default fixture takes about 30 s at 400 ms per frame.
- Pair each UI proof with a read through `scripts/db.sh`.

## Proof and skip reporting

- Capture the action and the state after it with `capture(step)`, and record facts with `note({...})`.
- Database proof: `db.sh job <id>` saved next to the screenshots, `db.sh cursors <id>` empty, and `db.sh rebuild-check` exit 0 after any mutation.
- `browser.log` in the evidence folder has no `pageerror` and no unexpected `http 5xx`.
- When a path needs GitHub, the Lens or a real agent, report it as not verified locally. The one exception is the GitHub API the dashboard and `syncRepo` call, which a check can serve from a fake (see [Repositories](./repositories.md)). Name what blocked it: a `Task Not found: local/<task>` line in `logs/workflows.log`, a Lens 500, or the recording not applying a steer.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with Playwright`, and `Gotchas`. Each sub-feature says whether it is verifiable locally.

## Features

- [New job and live timeline](./new-job.md) covers the job form, the job page header, the live timeline, reloads, the repository setup before turn 1, and the stored events behind each row.
- [Board](./board.md) covers the stage columns, the job cards and the board's live updates.
- [Job controls](./job-controls.md) covers Stop, Interrupt, Steer, Take over, Hand back, Retry and the Command, Diff and Files tabs.
- [Inbox and activity](./inbox-and-activity.md) covers the Inbox items and the activity log of what people did.
- [Sign-in and the owner gate](./auth.md) covers signed-out redirects, 401s on streams, the owner binding, refused accounts and passkeys.
- [Members and invites](./members.md) covers inviting by GitHub login, joining through the link, what a member may do, revoking, removing and the seat rows in the activity log.
- [Connections](./connections.md) covers the Connect page for harness credentials.
- [Repositories](./repositories.md) covers adding, disabling and enabling repositories, each repository's policy (autonomy, cap, default harness), the recipe read from each repository's main, and the webhook that disables a repository the GitHub App lost.
- [Workspace settings](./settings.md) covers the `/settings` page, the `settings` row and its `settings.changed` facts, the New job form's preset and the member's 404.
- [Spend](./spend.md) covers the model spend, tokens and not metered per turn, and the sandbox compute estimate, on the board card and the job page, and the `/spend` page by agent, model and repository.
- [Jobs list](./jobs-list.md) covers the `/jobs` table, its filters in the URL, its pages and `jobs.claimed_at`.
- [Base snapshot](./base-snapshot.md) covers the dashboard card for the base sandbox snapshot and its `Build again` button.
- [Health](./health.md) covers the `/health` page: sources and their last delivery, provider connections, live sandboxes against the group's limit, the last reconcile tick and sweep, snapshots, and what an owner sees that a member does not.
- [Setup checklist](./setup.md) covers the `/setup` page, its step states, the header link and the home page line.
