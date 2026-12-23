<h1 align="center">Software Factory V2</h1>

<p align="center"><b>Coding agents that turn your team's tickets into pull requests, while you watch.</b></p>

<p align="center">
  <a href="https://render.com/deploy?repo=https://github.com/ski043/marshal-factory-v2"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render" height="32"></a>
  &nbsp;
  <a href="https://render.com"><img src="https://img.shields.io/badge/built%20on-Render-000000?style=flat-square&logo=render&logoColor=white" alt="Built on Render" height="32"></a>
  &nbsp;
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0057FF?style=flat-square" alt="MIT License" height="32"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img alt="A job in the dashboard: the agent's plan, its live activity, the diff and the cost so far" src="docs/images/hero-light.png">
</picture>

You file a ticket from the dashboard, label a GitHub or Linear issue `factory`, or type `/factory` in Slack. Within a minute the factory starts a fresh [Render Sandbox](https://render.com/docs/sandboxes) for it, clones the repo on its own branch, and runs a coding agent there: Claude Code, Codex, Cursor, Grok Build or OpenCode. The agent plans, implements and verifies the change. Every step, tool call and dollar streams live to the dashboard. When the agent needs a decision, the question lands in your Inbox (and in Slack or on the Linear issue), and the agent continues once you answer. You can steer it mid-run, or take the job over yourself.

When the work is done, the factory pushes the branch and opens a pull request. In a repo you set to **Auto**, it merges the PR once your required checks are green and the agent is confident it built what the ticket asked for, and reverts the merge if it turns `main` red. Everything else is handed to you to review and merge.

<p align="center"><img src="docs/images/live-run.gif" alt="A job running live: the plan fills in, tool calls stream in, the cost ticks up" width="900"></p>

## The whole factory

Everything runs on [Render](https://render.com). One Blueprint (`render.yaml`) creates all of it in your own Render account. Follow the numbers for one ticket's path to a merged pull request.

![The whole factory: sources, the Render services, you and GitHub, with the numbered path one ticket takes](docs/images/factory-diagram.png)

1. **A ticket arrives.** The dashboard form, a GitHub or Linear webhook, or a Slack command reaches the Web Service.
2. **It is recorded as events.** Every step of every job is an event in Render Postgres. The board, the timeline and the spend are folds of that log, and Postgres pushes each new event to the open dashboards.
3. **The Cron Job wakes due jobs.** Once a minute it starts the `reconcile` task, which finds jobs that are due and dispatches them.
4. **A Render Workflow runs a turn.** `runTurn` starts or resumes the job's Render Sandbox, and a small driver inside it runs the agent over ACP.
5. **The sandbox reports back.** The agent's activity and cost flow back into the event log. A Claude turn on the factory's own key reaches the model through the metered proxy, so its cost is exact to the call.
6. **You watch and step in.** The board and the job page update live. Answers, steers and takeovers go back as intents the workflows act on.
7. **`openPr` pushes the branch** and opens the pull request with the factory's GitHub App.
8. **Merge.** The factory merges when CI is green and the repo allows it, or hands the PR to you.

## A tour

<table>
  <tr>
    <td width="50%"><b>Home</b><br>What needs you, what is running, and a composer to file the next job.</td>
    <td width="50%"><b>Board</b><br>Every job by stage. Cards update live as agents move.</td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png"><img alt="Home" src="docs/images/home-light.png"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png"><img alt="The jobs board" src="docs/images/board-light.png"></picture></td>
  </tr>
  <tr>
    <td><b>Diff</b><br>The branch's changes, file by file, while the agent is still working.</td>
    <td><b>Inbox</b><br>Questions, PRs to review and failures, each with its one action.</td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/diff-dark.png"><img alt="The diff of a job" src="docs/images/diff-light.png"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/inbox-dark.png"><img alt="The Inbox" src="docs/images/inbox-light.png"></picture></td>
  </tr>
  <tr>
    <td><b>Spend</b><br>What every job, repo and harness cost, by day.</td>
    <td><b>Health</b><br>Webhooks, harnesses, the reconcile task, sandboxes and snapshots at a glance.</td>
  </tr>
  <tr>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/spend-dark.png"><img alt="Spend" src="docs/images/spend-light.png"></picture></td>
    <td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/health-dark.png"><img alt="Health" src="docs/images/health-light.png"></picture></td>
  </tr>
</table>

## What you get

- **Five agents, your logins.** Claude Code, Codex, Cursor, Grok Build and OpenCode — an API key, or your own subscription sign-in where the provider offers one. Pick a default per factory, per repo or per job.
- **Tickets from where your team already works.** The dashboard, GitHub issues, Linear issues and Slack.
- **One sandbox per job.** Each job gets its own Render Sandbox built from a pinned base snapshot, with a warm snapshot per repo so setup runs once.
- **Watch it live.** The plan, every tool call, the diff and the running cost, pushed to the page as they happen.
- **Step in at any point.** Answer a question, steer the agent mid-turn, interrupt it, or take the job over and finish it yourself.
- **Merges you can trust.** Per repo autonomy (**Off**, **Trial**, **Auto**). Auto merges only green, conflict-free PRs the agent is confident about, and reverts a merge that turns `main` red. Trial records what it would have done.
- **Every step on the record.** An append-only event log you can replay. The board, the timeline and the spend are rebuilt from it.
- **Your team, your account.** Invite members with roles. Sign in with GitHub or a passkey. Credentials are sealed with a key only your Render account holds.

## The pieces

| Piece | Runs on | What it does | Where |
|---|---|---|---|
| Dashboard | Render Web Service | The board, job pages, Inbox, settings, the GitHub, Linear and Slack webhooks, and the metered model proxy. | [`apps/web`](apps/web) |
| Workflows | Render Workflows | One task per pipeline step: `advanceJob`, `runTurn`, `openPr`, `reconcile` and more. The only code that moves job state. | [`apps/workflows`](apps/workflows) |
| Reconcile | Render Cron Job | Starts the `reconcile` task once a minute. It does no work itself. | [`apps/reconcile`](apps/reconcile) |
| Event store | Render Postgres | The append-only event log, its projections, and live updates to the dashboard. | [`packages/db`](packages/db) |
| Driver | Render Sandboxes | Runs inside each job's sandbox and drives the agent over ACP. | [`packages/driver`](packages/driver) |
| Domain | – | Pure logic: stages, the job and turn state machines, merge decisions. | [`packages/core`](packages/core) |

[docs/architecture.md](docs/architecture.md) explains how they fit together, and [prd.md](prd.md) says what the product does and what is out of scope.

## Use it

- **File a job.** Type it into the composer on Home, add the `factory` label to a GitHub or Linear issue, or run `/factory <what to do>` in Slack.
- **Answer.** When an agent asks, the question shows in your Inbox, on Home and on the job. Reply there, in Slack or on the Linear issue.
- **Steer or take over.** On a running job, type into the steer box to redirect the agent, or press **Take over** to drive the job yourself.
- **Review.** A PR the factory doesn't merge on its own waits in your Inbox. Merge it from the dashboard or on GitHub.
- **Tune it.** **Settings** sets the default harness and model and how many jobs run at once. Each repo on **Repositories** sets its own autonomy, harness and cap.

## Deploy your factory

You need a Render account with a payment method, a GitHub account that can install apps on your repositories, and a credential for at least one agent (an Anthropic, OpenAI, Cursor or xAI key, or a subscription login). Every step happens in a browser. It takes about 15 minutes, most of it the first build.

1. **Create a GitHub OAuth app** for sign-in at [GitHub developer settings](https://github.com/settings/applications/new), with placeholder URLs for now. Copy its client ID and a new client secret.
2. **Create a Render API key** in [Render account settings](https://dashboard.render.com/u/settings#api-keys).
3. **Click [Deploy to Render](https://render.com/deploy?repo=https://github.com/ski043/marshal-factory-v2)** and fill in the values below. Wait until `factory-web` is **Live**.
4. **Point the OAuth app at your dashboard.** Open the `factory-web` URL. Until you first sign in, its sign-in page shows the exact Homepage URL and Authorization callback URL with copy buttons and a link to [GitHub developer settings](https://github.com/settings/developers). Paste both into the OAuth app and save.
5. **Sign in and open Setup.** The `/setup` page walks you through the rest and ticks each step off: a passkey, backing up the encryption key, the GitHub App, a harness, the base snapshot and your first repository.

| Variable | Value |
|---|---|
| `RENDER_API_KEY` | The Render API key. |
| `GITHUB_CLIENT_ID` | The OAuth app's client ID. |
| `GITHUB_CLIENT_SECRET` | The OAuth app's client secret. |
| `FACTORY_OWNER_GITHUB_LOGIN` | Your GitHub login. Only this account can sign in as the owner. |
| `ANTHROPIC_API_KEY` | Optional. Leave it empty if you use only Codex, Cursor or Grok, or a Claude subscription login. |

<details>
<summary><b>Why the OAuth app needs a second edit</b></summary>

GitHub sends the sign-in callback only to the URL registered on the OAuth app. Render picks the dashboard URL when it creates the service, often with a random suffix, and GitHub OAuth apps have no manifest flow and no API. So you can register the real URL only after the first deploy. You do this edit once.

Signing in through the GitHub App instead would not remove this step. The App is private to your account, and GitHub lets only the account that owns a private App authorize it, so the people you invite could not sign in. [Why sign-in keeps its own OAuth app](docs/architecture.md#why-sign-in-keeps-its-own-oauth-app) has the details.

</details>

<details>
<summary><b>Each Setup step in detail</b></summary>

1. Open the dashboard URL and sign in with GitHub as the owner.
2. Open **Settings › Account** and click **Add passkey**. A passkey signs you in when GitHub is unavailable.
3. Open **Setup › Encryption key**. Copy the `FACTORY_ENCRYPTION_KEY` value from the `factory-shared` environment group in Render into a password manager, then click **I've saved it**. Until you do, Render holds the only copy, and every sealed credential depends on it. The factory never shows the key.
4. Open **Setup › GitHub App**. Click **Create GitHub App** and confirm on GitHub. GitHub creates the App with its webhook already pointed at the factory and a secret the factory stores, so there is nothing to configure.
5. On the same page, click **Install on repositories** and pick the repositories the factory may work on. The **Webhook** card reads **Waiting for the first delivery** until GitHub sends one, on the install or the next push or pull request, and then **Working**. If none ever arrives, check that **Active** is ticked under **Webhook** in the App's settings, then click **Reset webhook**.
6. Open **Settings › Harnesses** and connect at least one harness with an API key or a subscription sign-in. Claude Code runs on `ANTHROPIC_API_KEY` and needs no step here. To run it on your own login instead, run `claude setup-token` on your machine and paste the token on this page. A saved Claude key or token wins over `ANTHROPIC_API_KEY`.
7. Open **Health** and wait until **Snapshots** shows the base Render sandbox snapshot as **Ready**. The factory starts the build by itself within a minute of the first deploy. If it fails three times in a row, read the error in the Snapshots detail and click **Build again**.
8. Open **Repositories** and click **Add** next to a repository the GitHub App is installed on. Or set `FACTORY_DEMO_REPO` to `owner/name` on `factory-web` in Render, and Render redeploys the service and registers the repository.
9. File your first job with the composer on Home.

The Setup page also lists two optional steps, **Connect Linear** (`/setup/linear`) and **Connect Slack** (`/setup/slack`). Once a repository is registered, adding the `factory` label to one of its GitHub issues files a job too.

</details>

<details>
<summary><b>Running the factory day to day</b></summary>

- **Settings › General** sets the default harness, the default model and how many jobs run at once. A repository on **Repositories** can set its own default harness and model and its own cap on running jobs. `FACTORY_MAX_RUNNING_JOBS` only seeds the first value.
- **Health** shows whether webhooks arrive, harnesses are connected, the reconcile task on Render Workflows runs each minute, Render sandboxes have room, and how the base and warm Render sandbox snapshots built. Every signed-in member can open it.
- A merged or failed job is archived 7 days after its last move, once no inbox item is left for it, and leaves the board. An archived job loses its timeline 90 days later and keeps a summary and its spend. Change the windows with `FACTORY_ARCHIVE_AFTER_DAYS` and `FACTORY_RETENTION_DAYS` on `factory-workflows`.
- Render keeps the only copy of `FACTORY_ENCRYPTION_KEY`, in the `factory-shared` environment group. The factory seals provider credentials and the GitHub App's private key with it. If the key is lost, every sealed credential is lost with it.

</details>

## Security model

- **The sandbox is untrusted.** Agent code runs in its own Render Sandbox per job. The driver inside it never sees the database, the GitHub write token or the server's model key. A Claude turn on that key goes through the factory's proxy with a per-turn token.
- **Secrets stay sealed.** Provider credentials and the GitHub App key are encrypted with `FACTORY_ENCRYPTION_KEY`. The dashboard never unseals them.
- **Every action checks who you are.** Every server action authorizes first. Only the owner changes how much the factory may merge on its own.
- **Merges have hard limits.** The factory merges only its own PRs against `main`, with green required checks and no foreign commits, and never a change to `.github/` or the repo's recipe without you.

## Develop locally

[AGENTS.md](AGENTS.md) lists the commands, the repo layout, and the rules the code does not show. Start there.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
```

`bun test` needs Docker. To run the dashboard and the workflows against a disposable local factory, use the [verify skill](.claude/skills/verify/SKILL.md). It needs no Render or GitHub account and calls no model. `.env.example` lists every environment variable, the service that reads it, and whether it is required.

## License

Software Factory V2 is released under the [MIT License](LICENSE). Built on [Render](https://render.com).

Parts of `packages/db`, `packages/sandbox`, and `packages/github` are adapted from [render-examples/software-factory](https://github.com/render-examples/software-factory), under its MIT License. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) has the details.
