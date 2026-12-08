# Software Factory V2

Software Factory V2 runs coding agents on your team's tickets and turns each ticket into a pull request. Each job runs in its own Render Sandbox. You watch it live in a dashboard, answer the agent's questions, steer it, or take it over. One team deploys one factory on its own Render account.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/ski043/marshal-factory-v2)

The agents are Claude Code, Codex, Cursor, and Grok Build. Jobs come from the dashboard form. [prd.md](prd.md) describes the product and what is out of scope. [docs/architecture.md](docs/architecture.md) describes how it is built.

## What you need

- A Render account with a payment method. The Blueprint creates a Postgres database, a web service, a Workflow service, and a cron job on paid plans.
- A GitHub account that owns or can install apps on the repositories you want the factory to work on.
- At least one model provider credential:
  - an Anthropic API key, for Claude Code
  - an OpenAI API key or a ChatGPT login, for Codex
  - a Cursor API key or a Cursor login, for Cursor
  - an xAI API key or a Grok login, for Grok Build

You need no command line on your own machine. Every step happens in a browser.

## Deploy your factory

The steps take about 15 minutes. Most of that time is the first build and the sandbox image.

### Collect three values before you deploy

1. Create a Render API key in [Render account settings](https://dashboard.render.com/u/settings#api-keys). The factory uses it to start workflow tasks and sandboxes.
2. Create a GitHub OAuth app at [GitHub developer settings](https://github.com/settings/applications/new). The dashboard uses it for sign-in. You do not know the dashboard URL yet, so enter placeholders:
   - **Homepage URL**: `https://example.com`
   - **Authorization callback URL**: `https://example.com/api/auth/callback/github`
3. Copy the app's **Client ID**. Click **Generate a new client secret** and copy the secret.

### Deploy the Blueprint

1. Click **Deploy to Render** above.
2. Enter the values Render asks for:

   | Variable | Value |
   |---|---|
   | `RENDER_API_KEY` | The Render API key. |
   | `GITHUB_CLIENT_ID` | The OAuth app's client ID. |
   | `GITHUB_CLIENT_SECRET` | The OAuth app's client secret. |
   | `FACTORY_OWNER_GITHUB_LOGIN` | Your GitHub login. Only this account can sign in as the owner. |
   | `ANTHROPIC_API_KEY` | Your Anthropic API key. Leave it empty if you use only Codex, Cursor, or Grok. |

3. Click **Deploy Blueprint**. Render generates the session secret and the encryption key, creates the database, and runs the migrations.
4. Wait until `factory-web` shows **Live**. Copy its URL, such as `https://factory-web-abcd.onrender.com`.

### Point sign-in at your dashboard

GitHub OAuth apps have no manifest flow and no API, and Render picks the dashboard URL when it creates the service, often with a random suffix. So the OAuth app can only name the real URL after the first deploy.

1. Open the OAuth app in [GitHub developer settings](https://github.com/settings/developers).
2. Set **Homepage URL** to the dashboard URL.
3. Set **Authorization callback URL** to the dashboard URL followed by `/api/auth/callback/github`.
4. Click **Update application**.

### Set up the factory in the dashboard

Open **Setup** in the dashboard header to follow along. The `/setup` page lists these steps in order, marks each one done from the factory's own state, and links to the page that does it.

1. Open the dashboard URL and sign in with GitHub as the owner.
2. Open **Account** in the header and click **Add passkey**. A passkey signs you in when GitHub is unavailable. The Setup page marks the step done once you hold one.
3. Open **GitHub App** in the header. Click **Create GitHub App** and confirm on GitHub.
4. On the same page, install the App on the repositories the factory may work on and click **Configure webhook**.
5. Open **Connect** in the header and connect at least one provider with an API key or a subscription login. Claude Code uses `ANTHROPIC_API_KEY` and needs no step here.
6. Wait until the **Base sandbox snapshot** card on the dashboard home shows **Ready**. The factory starts the build by itself within a minute of the first deploy. If the card shows **Failed** after three tries, read the error and click **Build again**.
7. Register a repository. Set `FACTORY_DEMO_REPO` to `owner/name` on `factory-web` in Render. Render redeploys the service and registers the repository.
8. File your first job with the form on the dashboard home page.

### Back up the encryption key

Render keeps the only copy of `FACTORY_ENCRYPTION_KEY`, in the `factory-shared` environment group. The factory seals provider credentials and the GitHub App's private key with it. Copy the value into a password manager. If the key is lost, every sealed credential is lost with it.

## Develop locally

[AGENTS.md](AGENTS.md) lists the commands, the repo layout, and the rules the code does not show. Start there.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
```

`bun test` needs Docker. To run the dashboard and the workflows against a disposable local factory, use the [verify skill](.claude/skills/verify/SKILL.md). It needs no Render or GitHub account and calls no model.

`.env.example` lists every environment variable, the service that reads it, and whether it is required.

## License

Software Factory V2 is released under the [MIT License](LICENSE).

Parts of `packages/db`, `packages/sandbox`, and `packages/github` are adapted from [render-examples/software-factory](https://github.com/render-examples/software-factory), under its MIT License. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) has the details.
