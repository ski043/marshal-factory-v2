# Repositories

The owner-only Repositories page (`requireCan("change_settings")`; a member gets a 404, checked by `checks/members.ts`) lists the registered repositories with their Enabled or Disabled state, and below them the repositories the GitHub App's installations reach that are not registered yet. The owner adds a repository, and disables or enables a registered one. The New job form offers only enabled repositories. When GitHub tells the factory that the App lost a repository, the webhook disables it, and the page marks it `GitHub App has no access`.

## Sub-features

- `repos-empty` shows `No GitHub App yet` with a link to `/setup/github-app` when no App is stored. Local.
- `repos-list` lists the reachable, unregistered repositories under `Available to add`, with `Private` on a private one. Local, through the fake GitHub.
- `repos-add` registers a repository enabled. The server re-reads GitHub's list before it writes. Local.
- `repos-toggle` disables and enables a registered repository. Enable re-checks that the App still reaches it. Local.
- `repos-webhook` disables a repository named in a signed `installation_repositories` `removed` delivery. Local, by posting the delivery from the check.
- `repos-unreachable` shows `GitHub did not answer` when the GitHub API fails. Local, by stopping the fake.
- A real installation, a real `installation` or `installation_repositories` delivery, and the App's install page. Render only.

## How to get to it (user POV)

- Choose `Repositories` in the header.

## Driving it with Playwright

Preconditions:

- Baseline from the README.
- A fake GitHub serves the run's `FACTORY_LOCAL_GITHUB_API_URL`. Start it in the check with `serveFakeGitHub(repos)` from `scripts/fake-github.ts`. It also stores the factory's GitHub App with the fake's key and a known webhook secret, replacing any App stored earlier in the run.

- **Empty.** Before any fake runs, open `/repos`. It reads `No GitHub App yet`.
- **List.** Open `/repos`. `getByRole("list", { name: "Repositories available to add" })` holds a `listitem` named after each seeded repository.
- **Add.** Click `getByRole("button", { name: "Add <repo>" })`. A status reads `<repo> added. New jobs can use it.`, and `getByRole("list", { name: "Registered repositories" })` shows the repository with `Enabled`.
- **Toggle.** Click `Disable <repo>`, then `Enable <repo>`. The status and the badge follow each click. The `Repository` select on `/` offers the repository only while it is enabled.
- **Webhook.** Remove the repository from the fake (`github.installations.delete(repo)`), then `fetch(webhookRequest(webhookSecret, "installation_repositories", body, { url: "<base>/api/github/webhook" }))` with `repositories_removed` naming it. The answer is 202. Open `/repos` again: the repository reads `Disabled` and `GitHub App has no access`, and `Enable <repo>` answers `The GitHub App cannot reach <repo>`.
- **Proof.** `db.sh rows "select enabled from repos where full_name = '<repo>'"` after each step, and `db.sh rows "select payload->>'verdict' from events where stream = 'delivery:github:<guid>'"` reads `lost access to 1 repo`.

The ready-made check runs all of this: `bun .claude/skills/verify/checks/repositories.ts`.

## Gotchas

- The fake listens only while the check runs. After it exits, `/repos` reads `GitHub did not answer` and every other page that calls GitHub (`/setup/github-app`) fails the same way.
- The demo repository from `FACTORY_DEMO_REPO` is registered by `db:migrate`, and the fake does not reach it unless the check seeds it, so it reads `GitHub App has no access`.
- Repository rows persist for the whole run. The check names its repositories with a random suffix so it can run again.
- After an action the URL keeps `?result=…`, so a reload shows the last notice again. Open `/repos` to read the page without it.
