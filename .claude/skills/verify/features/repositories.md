# Repositories

The owner-only Repositories page (`requireCan("change_settings")`; a member gets a 404, checked by `checks/members.ts`) lists the registered repositories with their Enabled or Disabled state, and below them the repositories the GitHub App's installations reach that are not registered yet. The owner adds a repository, and disables or enables a registered one. The New job form offers only enabled repositories. Each registered repository shows what the factory last read from `.factory/setup.json` on its main: not read yet, no recipe, the recipe's short hash and read time, or why the file is not a recipe and which good recipe is kept. When GitHub tells the factory that the App lost a repository, the webhook disables it, and the page marks it `GitHub App has no access`. Each registered repository also has a Secrets section, where the owner saves and deletes the secrets its setup commands get. The section shows names, purposes, `Required`, `Set` with the update time, `Missing` or `Not set`, and never a value.

## Sub-features

- `repos-empty` shows `No GitHub App yet` with a link to `/setup/github-app` when no App is stored. Local.
- `repos-list` lists the reachable, unregistered repositories under `Available to add`, with `Private` on a private one. Local, through the fake GitHub.
- `repos-add` registers a repository enabled. The server re-reads GitHub's list before it writes. Local.
- `repos-toggle` disables and enables a registered repository. Enable re-checks that the App still reaches it. Local.
- `repos-webhook` disables a repository named in a signed `installation_repositories` `removed` delivery. Local, by posting the delivery from the check.
- `repos-recipe` starts the `syncRepo` task on Add and on `Refresh recipe <repo>`. The task reads the recipe from the fake GitHub, and the row shows the result once it finishes. Local.
- `repos-recipe-push` starts `syncRepo` for every signed `push` delivery to main of a registered repo, whatever files its commits list, and again for a redelivery. Local, by posting the delivery from the check.
- `repos-secrets` saves a secret through a password field and shows `Set`, never the value. A job whose setup needs it gets it; a value setup prints shows `[redacted]` in the setup log; a missing required secret fails setup with `required secrets are not saved: <names>`. Local, through the fake GitHub, with setup running on this machine.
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
- **Recipe.** Seed the repository with a recipe: `serveFakeGitHub({ [repo]: { installation: 7, files: { ".factory/setup.json": "…" } } })`. After Add, reload `/repos` until the row reads `Recipe <first 12 of the hash>.` The task runs after the action redirects, so the first load may still read `Recipe not read yet.` Push a broken file with `served.github.pushAsHuman(repo, "main", { ".factory/setup.json": "{ not json" })`, click `Refresh recipe of <repo>`, and the status reads `Reading the recipe on <repo>'s main.` Reload until the row reads `Recipe invalid: .factory/setup.json is not valid JSON.` and `Last good recipe kept (<short hash>).` Then push a fixed recipe to the fake and post `webhookRequest(webhookSecret, "push", body, { url })`, where `body` has `ref: "refs/heads/main"`, the new `after` sha, `repository: { full_name, default_branch: "main" }` and a commit whose `modified` lists only `README.md`, so the read cannot depend on the file list. The answer is 202, and the row reads the new recipe's hash with no error.
- **Secrets.** In the repository's `region` named `Secrets of <repo>`, fill `getByLabel("Value of <NAME> of <repo>")` (a password field, so it has no `textbox` role in Playwright's locator) and click `Save <NAME> of <repo>`. The status reads `<NAME> saved for <repo>.`, the URL names the secret but not the value, the field is empty again, and the row reads `Set`. With no env names in the recipe, a `Name of a new secret of <repo>` field appears for a free-form name. `Delete <NAME> of <repo>` removes it. Then start a job in the repository and read its timeline: `Ran the repository's setup.`, or `Setup failed: required secrets are not saved: <names>.` with no exit code, or a setup log where the value reads `[redacted]`.
- **Proof.** `db.sh rows "select recipe_hash, main_sha, error from repo_recipes where repo = '<repo>'"` after each read: the hash stays while `main_sha` and `error` follow main. `db.sh rows "select enabled from repos where full_name = '<repo>'"` after each step, and `db.sh rows "select payload->>'verdict' from events where stream = 'delivery:github:<guid>'"` reads `lost access to 1 repo`.

The ready-made checks run all of this: `bun .claude/skills/verify/checks/repositories.ts`, `bun .claude/skills/verify/checks/recipe.ts` and `bun .claude/skills/verify/checks/secrets.ts`. The secrets check also searches every table for each value as text and expects no hit: `repo_secrets` holds only sealed `v2.` values.

## Gotchas

- The fake listens only while the check runs. After it exits, `/repos` reads `GitHub did not answer` and every other page that calls GitHub (`/setup/github-app`) fails the same way.
- The demo repository from `FACTORY_DEMO_REPO` is registered by `db:migrate`, and the fake does not reach it unless the check seeds it, so it reads `GitHub App has no access`.
- Repository rows persist for the whole run. The check names its repositories with a random suffix so it can run again.
- A repository the fake does not seed with files has no main, so its `syncRepo` run fails with a 404 in `logs/workflows.log`, and the row stays `Recipe not read yet.`
- Setup runs on this machine as you, with no agent user and no `runuser`, so the check cannot show that root's own steps do not see a secret. With no agent user, the leak scan reads only the checkout. Playwright's `trace.zip` records the Save request's body, so the check's throwaway value is in it.
- After an action the URL keeps `?result=…`, so a reload shows the last notice again. Open `/repos` to read the page without it.
