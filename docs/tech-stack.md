# Software Factory V2: Tech Stack

Companion to [prd.md](../prd.md) and [architecture.md](architecture.md). The baseline is V1's stack, with Neon, Vercel, Modal and T3 replaced by Render.

Pin exact versions in `package.json` when the repo is scaffolded. Versions below are the families we target, not pins.

## Runtime and tooling

| Choice | Use | Why |
|---|---|---|
| **TypeScript 5** (strict) | Everything | Same as V1 |
| **Bun 1.x** | Package manager, workspaces, scripts, test runner, local dev | Same as V1. Fast installs and tests |
| Production runtime | **Web and Cron: Bun** (included in Render's native `node` runtime; pin with `BUN_VERSION`). **Workflows: Bun** on the `node` runtime (the service accepts only `node`/`python`, but `bun` is on the path and starts the service; confirmed in [spike 02](archive/spikes/02-live-results.md)) | [Spike 01](archive/spikes/01-desk-research.md#r5-bun-on-render). Shared packages avoid Bun-only APIs (`bun:sqlite`, `Bun.serve`) |
| **zod 4** | Every boundary: webhooks, events, ACP payloads, recipe, settings, env | Same as V1 |
| **ESLint 9** + a boundary lint rule | Keeps `packages/core` pure and stops `apps/web` from importing write paths | V1 had a lint-boundary regression; keep it |

## Web (dashboard)

| Choice | Use |
|---|---|
| **Next.js 16** (App Router) | Dashboard, server actions, route handlers for webhooks and SSE |
| **React 19** | UI |
| **Tailwind CSS 4** + **shadcn/ui** (Base UI primitives) | Components, the same setup as V1 |
| **lucide-react** | Icons |
| **motion** | Board transitions |
| **react-hook-form** + zod resolvers | Forms |
| **next-themes** | Dark/light |
| **@pierre/diffs** (fallback: react-diff-view) | Diff tab |
| Chat/timeline UI | Built on shadcn. Consider AI Elements or assistant-ui pieces for the message and tool-call rendering, but the timeline renders *factory events*, not AI SDK messages, so we own the component |
| SSE | Native `ReadableStream` route handlers, `EventSource` in the browser |

## Auth

| Choice | Use |
|---|---|
| **Better Auth** | Sessions, GitHub OAuth, passkeys plugin, Drizzle adapter |
| Roles | `role` column on `users` (`owner` or `member`) plus our own `invites` table. Better Auth's admin or organization plugins are optional and only used if they fit one team per deployment cleanly |

## Data

| Choice | Use |
|---|---|
| **Render Postgres** | All durable state |
| **Drizzle ORM** + **drizzle-kit** | Schema, migrations, queries (same as V1) |
| **pg** (node-postgres) | Driver. Pooled for web, direct for migrations |
| **Render Key Value** (Valkey/Redis-compatible) | Pub/sub for live updates, leases, rate limits |
| **ioredis** (or `redis` v5) | KV client. Pick one in scaffolding; both support pub/sub |

## Render platform

| Choice | Use |
|---|---|
| **@renderinc/sdk** | Workflow task definitions, triggering runs from web, Sandboxes (create, exec, files, snapshots, network policy) |
| **Render API** (REST) | Writing the GitHub App credentials back into the env group during setup |
| **render.yaml** Blueprint | Web, workflow, cron, Key Value, Postgres, env groups |

## Integrations

| Choice | Use |
|---|---|
| **GitHub App** + **Octokit** (`@octokit/app`, `@octokit/rest`, `@octokit/webhooks`) | Installation tokens, PRs, checks, merges, reverts, issue source, webhooks |
| **Linear SDK** (`@linear/sdk`) or the GraphQL API as V1 used it | Linear source |
| **Slack**: Web API (`@slack/web-api`) + request signing | Notifications, interactivity, slash command, shortcut. V1 used raw requests, and we keep whichever ports cleanly |

## Sandbox side (baked into the base image)

| Choice | Use |
|---|---|
| Base image | Public OCI image on GHCR (linux/amd64), imported into each deployment's sandbox group with `sandboxes.images.import`. Render doesn't build Dockerfiles |
| **@agentclientprotocol/sdk** (ACP TypeScript SDK, protocol v1) | The driver's ACP client |
| **Claude Code** via `@agentclientprotocol/claude-agent-acp` | Harness (the adapter bundles `claude`) |
| **Codex** via `@agentclientprotocol/codex-acp` | Harness (bundles `@openai/codex`) |
| **Cursor CLI** (`agent acp`) | Harness |
| **Grok Build** (`grok agent --always-approve stdio`) | Harness |
| **@modelcontextprotocol/sdk** | `factory-report` MCP server (same as V1) |
| **pstack** + `playbooks/` | Agent playbooks (same as V1) |
| git, gh-less | The agent has no `gh` and no GitHub write token. PR actions go through `factory-report` tools |

## Testing

| Choice | Use |
|---|---|
| `bun test` | Unit tests for `packages/core` and adapters |
| Regression scripts against a throwaway Postgres | V1's `*-regressions.ts` approach, pointed at a disposable Render Postgres database or a local Postgres in CI instead of Neon branches |
| Fakes in `packages/testing` | GitHub, Linear, Slack, Sandbox and an ACP agent, so the whole pipeline runs with no network |
| Test-mode guard | Real clients refuse to run under test (V1's `forbidInTest`) |

## Explicitly not used

- **Neon** (Postgres, Auth, Realtime, Functions), replaced by Render Postgres, Better Auth, Key Value and the Web Service.
- **Vercel**, replaced by the Render Web Service.
- **Modal**, replaced by Render Sandboxes.
- **T3 Code**: the harness abstraction is ACP, threads are ACP sessions plus sandbox disk, and the UI is the dashboard.
- **The Mac runner and launchd**, replaced by Render Workflows and the Cron Job.
