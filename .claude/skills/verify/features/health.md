# Health

`/health` shows every signed-in person why jobs might stall. It has five sections: Sources, Provider connections, Sandboxes, Reconcile and Snapshots. Each one carries an `OK`, `Warning` or `Problem` badge and the reasons behind it. `healthOf` in `packages/core/src/health.ts` decides the levels from the readings that `healthReadings` in `apps/web/src/health-readings.ts` loads. The `reconcile` workflow task writes the tick and sweep readings to the `heartbeats` table. Owners also see fix links and the GitHub App's webhook state. The header has a `Health` link for everyone.

## Sub-features

- `health-sections` are the five cards, each a `region` named after its title, with `data-section` and `data-level` (`ok`, `warn`, `error`). The reasons are the `li` items under `[data-reasons]`. The paragraph under the heading carries `data-overall`. Local.
- `health-sources` lists one row per source that recorded a delivery, plus GitHub when it has none, as `[data-source]`. Each row shows the last delivery's event, verdict, age and the count in the last 24 hours. A Linear or Slack delivery shows up without a code change, because the read asks for every source in `SOURCES`. Local, with a signed webhook to `/api/github/webhook`.
- `health-hook` is the owner's `[data-hook]` line (`no_app`, `here`, `elsewhere`, `missing`, `unknown`), read live from GitHub's `/app/hook/config`. Members get no hook line, and the page makes no GitHub call for them. Local, through the fake GitHub.
- `health-readings` are the Sandboxes and Reconcile cards: live sandboxes in the factory's group against the group's `concurrencyLimit`, the last tick's steps, and the last sweep. Local only from readings the check writes, because `reconcile` is not registered locally.
- `health-fix-links` are the owner's `[data-fix]` links to `/setup/github-app`, `/connect` and `/repos`. Local.
- `health-nav` is the header `Health` link, shown to owners and members. Local.

## How to get to it (user POV)

- Click `Health` in the header.

## Driving it with Playwright

```sh
bun .claude/skills/verify/checks/health.ts
```

1. The check clears `heartbeats`, serves the fake GitHub with no webhook, and opens `/health` through the header link. Reconcile is `error` with `data-tick="never"`, Sandboxes is `warn`, Sources is `error` with `data-hook="missing"`, and the owner sees three fix links.
2. It points the fake App's webhook at the run and sends a signed `discussion` delivery. It then writes a 5-minute-old sweep that fills the group (4 of 4) and a tick whose `sweep` step has failed for 10 minutes, through `recordHeartbeat`. After a reload, the GitHub row shows `discussion.created`, Sources is `ok`, Sandboxes is `error`, and Reconcile is `error` with the stale tick and the repeated failure as reasons. The owner's `sweep` step row shows the failure's message.
3. It writes a fresh healthy reading, then an older full one. Sandboxes and Reconcile read `ok`, which proves an older write does not replace a newer reading.
4. It invites `hubot` through `/members`, or signs hubot in again when hubot is already a member, and opens `/health` as hubot. Hubot sees the same readings and the last delivery, but no fix links and no hook line. The check then writes a sweep whose group is `not_listed` and a tick whose `sweep` step failed for the first time. Hubot's step row shows the error class and not the message, Reconcile is `warn`, and Sandboxes is `warn`. Last, it writes a tick a minute later whose `sweep` step skipped the minute and carries a streak of two failures 10 minutes apart. The row reads `last run failed` with the class, and Reconcile is `error`.
5. Neither browser log has a page error or a 5xx.

## Gotchas

- The local factory registers no `reconcile` task, so the Sandboxes and Reconcile readings come from the check's own `recordHeartbeat` calls, the function `reconcile` calls. `apps/workflows/src/reconcile/reconcile.test.ts` proves that `reconcile` writes them.
- Snapshots stays `warn` on a fresh run until a job makes the local workflows server seed a ready base snapshot.
- `/api/health` is a separate public liveness probe that only pings the database. This page does not change it.
