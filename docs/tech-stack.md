# Software Factory V2: Tech Stack

Status: living reference. Last verified against package.json files on 2026-12-07.

Companion to [prd.md](../prd.md) and [architecture.md](architecture.md). The baseline is V1's stack, with Neon, Vercel, Modal and T3 replaced by Render.

This page names version families, not pins. The `package.json` files at the root, in `apps/` and in `packages/` are the source of truth for versions. Every dependency there is pinned exactly, with no `^` or `~` range. The root `package.json` pins Bun in its `packageManager` field. `packages/sandbox/provision/base.sh` pins the tools in the sandbox base snapshot.

## Runtime and tooling

| Choice | Use | Why |
|---|---|---|
| **TypeScript 5** (strict) | Everything | Same as V1 |
| **Bun 1.x** | Package manager, workspaces, scripts, test runner, local dev | Same as V1. Fast installs and tests |
| Production runtime | **Web and Cron: Bun** (included in Render's native `node` runtime; pinned with `BUN_VERSION` in `render.yaml`). **Workflows: Bun** on the `node` runtime (the service accepts only `node`/`python`, but `bun` is on the path and starts the service; confirmed in [spike 02](archive/spikes/02-live-results.md)) | [Spike 01](archive/spikes/01-desk-research.md#r5-bun-on-render). Shared packages avoid Bun-only APIs (`bun:sqlite`, `Bun.serve`) |
| **zod 4** | Every boundary: webhooks, events, ACP payloads, recipe, settings, env | Same as V1 |
| **ESLint 9** + `typescript-eslint` boundary rules in `eslint.config.js` | Keeps `packages/core` and `packages/events` pure, keeps the sandbox-side driver away from credentials, and stops `apps/web` from importing write paths | V1 had a lint-boundary regression; keep it |

## Web (dashboard)

| Choice | Use |
|---|---|
| **Next.js 16** (App Router) | Dashboard, server actions, route handlers for webhooks and SSE |
| **React 19** | UI |
| **Tailwind CSS 4** + **shadcn/ui** on **Base UI** (`@base-ui/react`) | Components, the same setup as V1 |
| **lucide-react** | Icons |
| **motion** | Board transitions |
| **next-themes** | Dark/light |
| Diff tab | Our own component in `apps/web/src/components/job/diff.tsx`. No diff library is installed |
| Forms | No form library is installed |
| Chat/timeline UI | Built on shadcn. The timeline renders *factory events*, not AI SDK messages, so we own the component |
| SSE | Native `ReadableStream` route handlers, `EventSource` in the browser |

## Auth

| Choice | Use |
|---|---|
| **Better Auth** | Sessions, GitHub OAuth, Drizzle adapter (`apps/web/src/auth.ts`) |
| `@better-auth/passkey` | Passkeys added after a GitHub sign-in, on `@simplewebauthn`. The browser client is `apps/web/src/lib/auth-client.ts` |
| Owner | One owner per deployment. `FACTORY_OWNER_GITHUB_LOGIN` names the owner, and the `owner_binding` table pins that GitHub account on first sign-in |

## Data

| Choice | Use |
|---|---|
| **Render Postgres** | All durable state |
| **Drizzle ORM** + **drizzle-kit** | Schema, migrations, queries (same as V1) |
| **pg** (node-postgres) | Driver. Pooled for web, direct for migrations |
| Postgres `LISTEN`/`NOTIFY` | Live updates. `packages/db/src/store.ts` calls `pg_notify('events', ...)`, and `apps/web/src/services.ts` holds one `LISTEN` connection per process |

No Key Value instance or Redis client is part of the stack.

## Render platform

| Choice | Use |
|---|---|
| **@renderinc/sdk** | Workflow task definitions, triggering runs, Sandboxes (create, exec, files, snapshots, network policy) |
| **Render API** (REST, plain `fetch`) | Workspace, workflow and web service lookup in `packages/sandbox/src/render.ts` and `packages/sandbox/src/workflows.ts` |
| **render.yaml** Blueprint | Postgres, web, workflow, cron, env group |

## Integrations

| Choice | Use |
|---|---|
| **GitHub App** over the REST API | `packages/github` calls `api.github.com` with `fetch`. It signs the App JWT and verifies webhook HMACs with `node:crypto`. No Octokit package is installed. Installation tokens, PRs, merges, reverts, comments, webhooks and the App manifest flow live there. The App's credentials are stored in the `github_app` table |

Planned, not installed: Linear and Slack sources. Neither has a package or a dependency yet.

## Sandbox side (the base snapshot)

`packages/sandbox/provision/base.sh` provisions the base sandbox snapshot on Render's default image. Its pins live in that script, not in a `package.json`.

| Choice | Use |
|---|---|
| Base snapshot | Built by `base.sh` and captured as a Render snapshot inside the sandbox group (`packages/sandbox/src/base-snapshot.ts`). Render doesn't build Dockerfiles |
| **@agentclientprotocol/sdk** (ACP TypeScript SDK) | Installed in the snapshot for the harness adapters |
| **Claude Code** via `@agentclientprotocol/claude-agent-acp` | Harness (the adapter bundles the Claude Agent SDK) |
| **Codex** via `@agentclientprotocol/codex-acp` | Harness |
| **Cursor CLI** (`agent --force --approve-mcps acp`) | Harness, from a checksummed tarball |
| **Grok Build** (`grok agent --always-approve stdio`) | Harness, from `@xai-official/grok` |
| Driver bundles | `driver.mjs` and `report-mcp.mjs`, built by `bun run build:driver` and uploaded per turn. `report-mcp` is the `factory-report` MCP server, written against the protocol directly with no MCP SDK |
| git, no `gh` | The agent has no `gh` and no GitHub write token. PR actions go through `factory-report` tools |

`packages/driver/src/bin/harness.ts` holds the command and credentials for each harness.

## Testing

| Choice | Use |
|---|---|
| `bun test` | Unit and integration tests across `apps/`, `packages/` and `tests/` |
| Throwaway Postgres | `packages/testing/src/postgres.ts` starts a `postgres:17` container in Docker. Only `SKIP_DB_TESTS=1` skips those tests |
| Fakes in `packages/testing` | GitHub (`github.ts`, `git-http.ts`), Sandbox (`sandbox.ts`, `local-sandbox.ts`) and an ACP agent (`fake-acp.ts`), so the pipeline runs with no network. There are no Linear or Slack fakes |
| Repo checks in `tests/` | Doc links, lint boundaries and version pins |

`packages/testing/src/redis.ts` can start a throwaway Redis, but no test calls it.

## Explicitly not used

- **Neon** (Postgres, Auth, Realtime, Functions), replaced by Render Postgres, Better Auth, Postgres `LISTEN`/`NOTIFY` and the Web Service.
- **Vercel**, replaced by the Render Web Service.
- **Modal**, replaced by Render Sandboxes.
- **T3 Code**: the harness abstraction is ACP, threads are ACP sessions plus sandbox disk, and the UI is the dashboard.
- **The Mac runner and launchd**, replaced by Render Workflows and the Cron Job.
