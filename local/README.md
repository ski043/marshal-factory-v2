# The factory, for real, on this machine

`up.sh` runs the production factory locally: Postgres and one Podman container
per job attempt, the real workflow tasks (via `render workflows dev` running
`apps/workflows/src/dev/real.ts`), and the real dashboard. Agents run inside
containers as the `runner` user, driven by the same in-sandbox driver as on
Render, against real GitHub repos through a real GitHub App. This is not the
fake-agent harness in `.claude/skills/verify/`; that one proves the pipeline
without calling a model.

What is different from the Render deployment, and why:

- **No snapshots.** Containers always start from `localhost/factory-sandbox-base:local`
  (`local/image/`, built from your host's `opencode` and `bun` binaries). A
  ready base-snapshot row is seeded so jobs start; base and warm snapshot
  *builds* are not registered, so every job runs repo setup from scratch.
- **No suspend.** A waiting job's container keeps running (it is idle, so it
  costs nothing but memory). Containers are removed when a job ends.
- **Egress is not filtered.** Containers use `--network host` so a turn can
  reach the dashboard's model proxy on loopback. Treat a job's repo and its
  setup scripts as code you trust: they run with network access to this host's
  loopback services. The agent itself is still confined to its container and
  never sees the database or the GitHub App credentials.
- **GitHub cannot deliver webhooks to `localhost`.** Filing by dashboard form
  works immediately. Label- and comment-driven intake, CI status and answers
  arrive through the 5-minute source poll and the reactor's own polling
  instead of webhooks — slower, but complete. To get real webhooks, expose the
  dashboard through a tunnel and set `FACTORY_PUBLIC_URL` (and
  `BETTER_AUTH_URL`) in `local/.env` to the tunnel URL before `up.sh`.

## Prerequisites

- Podman (rootless is fine), Bun 1.4.5 (`mise install bun@1.4.5 && mise use bun@1.4.5`),
  the Render CLI (`curl -fsSL https://raw.githubusercontent.com/render-oss/cli/refs/heads/main/bin/install.sh | sh`),
  and `opencode` on the host (its binary goes into the sandbox image).

## Start

```sh
bun install --frozen-lockfile
local/up.sh
```

`up.sh` creates `local/.env` with generated secrets, starts Postgres in Podman
(persistent container `factory-local-pg`), builds the sandbox image if needed,
migrates, builds the driver and dashboard, starts the workflow server, the
dashboard and a reconcile loop (starts the `reconcile` task every 45 s), and
waits for health. State and logs are in `local/.state/`; credentials and data
persist across restarts in the Postgres container.

Stop with `local/down.sh`; add `--purge` to also delete the Postgres and
sandbox containers. Rebuild the sandbox image after updating the host's
OpenCode with `FACTORY_LOCAL_REBUILD_IMAGE=1 local/up.sh`, or by hand:
`local/image/build.sh`.

## First-run setup (in the dashboard)

1. **GitHub sign-in.** Create a GitHub OAuth app (in
   [developer settings](https://github.com/settings/developers)) with Homepage
   URL `http://localhost:3000` and Authorization callback URL
   `http://localhost:3000/api/auth/callback/github` (your sign-in page shows
   the same pair until an owner is bound). Put the client id and secret in
   `local/.env` (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`), set
   `FACTORY_OWNER_GITHUB_LOGIN` to your GitHub login, restart with
   `local/down.sh && local/up.sh`, and sign in (add a passkey afterwards).
2. **GitHub App.** On `/setup`, create the factory's GitHub App and install it
   on the repos it may work on. Its webhook points at this dashboard, which
   GitHub cannot reach — that is expected; the poll covers it (see above).
3. **Harness.** OpenCode is the wired-up harness here:
   - *Free models, no key:* the default `local/opencode-auth.json` is `{}`,
     which OpenCode reads as no providers authed. The free models run without
     a credential (subject to OpenCode's free-tier rate limits per IP). Point
     `FACTORY_LOCAL_OPENCODE_AUTH_FILE` in `local/.env` at another file to
     change this.
   - *Your key:* paste an OpenCode (Zen/Go) API key under
     **Settings → Harnesses → OpenCode**; turns then send it as
     `OPENCODE_API_KEY`. A saved key wins over the auth file.
   The other four harnesses' CLIs are not in the local image; their cards stay
   unconnected. Antigravity (`agy acp`) is not wired as a harness yet.
4. **Repository.** Add a repo under **Repositories** and file a job from Home.

## Configuration (`local/.env`)

Generated on first run: `FACTORY_ENCRYPTION_KEY` (seals every stored
credential — back it up; losing it loses them), `BETTER_AUTH_SECRET`.
Yours to fill: `FACTORY_OWNER_GITHUB_LOGIN`, `GITHUB_CLIENT_ID`,
`GITHUB_CLIENT_SECRET`.

Tunables: `FACTORY_LOCAL_WEB_PORT` (3000), `FACTORY_LOCAL_WORKFLOWS_PORT`
(8120), `FACTORY_LOCAL_PG_PORT` (55432), `FACTORY_LOCAL_SCRATCH_TURNS=1`
(smoke mode: turns run in a scratch repo instead of cloning, for trying a turn
before a GitHub App exists; `openPr` then settles as `failed: scratch_workspace`
and the job parks at its question).

## Troubleshooting

- Logs: `local/.state/logs/` (`web.log`, `workflows.log`, `migrate.log`, builds).
- Health: `curl localhost:3000/api/health`; the dashboard's Health page reads
  the same recordings the reconcile loop writes.
- Containers: `podman ps --filter label=factory-sandbox=1`;
  `podman logs factory-local-pg` for Postgres.
- A job stuck at `queued` usually means the reconcile loop or workflow server
  is down — check `workflows.log` for `Task Not found: local/<name>`, which
  means the dashboard asked for a task `real.ts` does not register.
