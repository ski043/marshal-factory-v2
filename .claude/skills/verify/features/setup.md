# Setup checklist

`/setup` lists the eight deploy steps in order and marks each one `Done` or `To do` from the factory's own state. Each step links to the page that does it. The header has a `Setup` link, and the dashboard home shows `N setup steps are left. Open the setup checklist` until no step is left to do. `setupChecklist` in `packages/core/src/setup.ts` maps the facts that `loadSetupFacts` in `packages/db/src/setup.ts` reads to the steps.

## Sub-features

- `setup-steps` shows each step as an `li` with `data-step` (`sign_in`, `passkey`, `github_app`, `install_app`, `provider`, `base_snapshot`, `repo`, `first_job`) and `data-state` (`done`, `todo`). The paragraph under the heading carries `data-setup-remaining`. Local, with seeded rows for the GitHub App, the webhook and failed base snapshots.
- `setup-home-line` is the home page line with the `Open the setup checklist` link. It disappears when `data-setup-remaining` reaches 0. Local.
- `setup-passkey` is the `Add a passkey` step. It links to `/account` and turns done once the owner adds a passkey there. Local, with a Chrome virtual authenticator.
- `setup-nav` is the header `Setup` link. Local.

How each step decides done:

| Step | Done when |
|---|---|
| `sign_in` | Always, because the page is owner-only. |
| `passkey` | The signed-in owner has a `passkeys` row. The step links to `/account`. |
| `github_app` | A `github_app` row exists. |
| `install_app` | The App's sealed secrets hold a webhook secret, which Configure webhook stores once GitHub accepted it. |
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

1. Fresh: the home line reads 5 steps left. `provider` and `repo` are done already, because `up.sh` sets `ANTHROPIC_API_KEY` and `FACTORY_DEMO_REPO`.
2. The `Add a passkey` link opens `/account`. With a virtual authenticator attached, `Add passkey` creates a `passkeys` row and `passkey` turns done.
3. A seeded failed base snapshot row: `base_snapshot` stays `todo` with `The last build failed`.
4. A job filed through the home form: `first_job` is done, and `base_snapshot` turns done once the local workflows server seeds its ready row.
5. A seeded GitHub App and webhook secret: every step is done, `data-setup-remaining` is 0, and the home line is gone.
6. Removing the passkey on `/account` turns `passkey` back to `todo`. The check leaves no passkey behind, so `checks/passkey.ts` still starts from an empty account.

## Gotchas

- The GitHub App, the webhook secret and the failed base snapshot are seeded rows, because the local factory has no GitHub and no `buildBaseSnapshot` task. Report those states as proven from seeded rows. The App's installation itself is not stored anywhere, so the page counts the stored webhook secret as the step's proof.
- The `provider` step without `ANTHROPIC_API_KEY` is covered by `packages/core/src/setup.test.ts` only, because `up.sh` always sets the key.
