# Setup checklist

`/setup` lists the eight deploy steps in order and marks each one `Done`, `To do` or `Coming` from the factory's own state. Each step links to the page that does it. The header has a `Setup` link, and the dashboard home shows `N setup steps are left. Open the setup checklist` until no step is left to do. `setupChecklist` in `packages/core/src/setup.ts` maps the facts that `loadSetupFacts` in `packages/db/src/setup.ts` reads to the steps.

## Sub-features

- `setup-steps` shows each step as an `li` with `data-step` (`sign_in`, `passkey`, `github_app`, `install_app`, `provider`, `base_snapshot`, `repo`, `first_job`) and `data-state` (`done`, `todo`, `coming`). The paragraph under the heading carries `data-setup-remaining`. Local, with seeded rows for the GitHub App, the webhook and failed base snapshots.
- `setup-home-line` is the home page line with the `Open the setup checklist` link. It disappears when `data-setup-remaining` reaches 0. Local.
- `setup-nav` is the header `Setup` link. Local.

How each step decides done:

| Step | Done when |
|---|---|
| `sign_in` | Always, because the page is owner-only. |
| `passkey` | Never. It shows `Coming` until passkeys land. |
| `github_app` | A `github_app` row exists. |
| `install_app` | The App's sealed secrets hold a webhook secret and a `delivery.recorded` event exists. The detail tells a secret without a delivery apart from no secret. |
| `provider` | A `connections` row exists, or `ANTHROPIC_API_KEY` is set on the web service. |
| `base_snapshot` | `newestBaseSnapshotOverview` is ready. The detail names the phase otherwise: not started, building, failed or exhausted. |
| `repo` | An enabled `repos` row exists. |
| `first_job` | A `jobs` row exists. |

## How to get to it (user POV)

- Click `Setup` in the header, or `Open the setup checklist` on the dashboard home.

## Driving it with Playwright

Preconditions:

- A fresh run. The check refuses a database that already holds a GitHub App, a job or a base snapshot row.

```sh
bun .claude/skills/verify/checks/setup.ts
```

The check reads every step's `data-state` at each stage and compares the whole map.

1. Fresh: the home line reads 4 steps left. `provider` and `repo` are done already, because `up.sh` sets `ANTHROPIC_API_KEY` and `FACTORY_DEMO_REPO`.
2. A seeded failed base snapshot row: `base_snapshot` stays `todo` with `The last build failed`.
3. A job filed through the home form: `first_job` is done, and `base_snapshot` turns done once the local workflows server seeds its ready row.
4. A seeded GitHub App and webhook secret: `github_app` is done, and `install_app` stays `todo` with `Tick Active`.
5. A seeded signed delivery: every step but the passkey is done, `data-setup-remaining` is 0, and the home line is gone.

## Gotchas

- The GitHub App, the webhook secret, the delivery and the failed base snapshot are seeded rows, because the local factory has no GitHub and no `buildBaseSnapshot` task. Report those states as proven from seeded rows. The App's installation itself is not stored anywhere, so the page infers it from the first signed delivery.
- The `provider` step without `ANTHROPIC_API_KEY` is covered by `packages/core/src/setup.test.ts` only, because `up.sh` always sets the key.
