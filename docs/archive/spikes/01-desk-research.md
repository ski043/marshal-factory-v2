# Spike 01: Desk research on the unconfirmed items

Date: 2026-11-23. Method: Render docs, the `@renderinc/sdk` 1.10.0 type definitions (`npm pack`), ACP adapter source on GitHub, and vendor docs. **Nothing here has been run against a live Render account yet.** Live checks are listed at the end.

Legend: ✅ confirmed by docs, types or source · 🟡 inferred · ❓ unknown, needs a live test

## R5: Bun on Render

| Service | Result |
|---|---|
| Web Service, Cron Job | ✅ Bun ships in all Render native runtimes (since April 2024). Set `runtime: node`, then `bun install` / `bun run …`. Pin the version with `BUN_VERSION`. [changelog](https://render.com/changelog/added-native-support-for-bun), [Bun guide](https://bun.com/guides/deployment/render) |
| Workflow service | ✅ Runtime is **`node` or `python` only, no Docker** ([Blueprint spec](https://render.com/docs/blueprint-spec)). 🟡 `bun` is probably on the node image too (same native runtime), but no docs say so. 🟡 `@renderinc/sdk` is plain CJS with no native deps (`fetch`, `eventsource`, `redis`). Tasks talk to the runner over a Unix socket (`RENDER_SDK_SOCKET_PATH`). ❓ That socket under Bun |

**Decision:** Bun for install, build, test and local dev everywhere. Web and Cron start with Bun. The Workflow service **builds to JS and starts with `node`**, which is the documented path. We switch it to Bun only if the live check passes.

## R6: Workflows API

- ✅ Workflows are declarable in Blueprints (`type: workflow`, `runtime: node`, `region` required, **no `plan` field**: compute plans are set per task in code). Workflows are skipped in preview environments. [changelog 2026-09-16](https://render.com/changelog/added-blueprint-support-for-render-workflows)
- ✅ From the Web Service:
  - `render.workflows.startTask("<workflow-slug>/<task>", args, { idempotencyKey })` starts a run without waiting and returns `taskRunId`.
  - `runTask` starts and waits.
  - Also available: `getTaskRun`, `listTaskRuns`, `cancelTaskRun`, `taskRunEvents`.
- ✅ An idempotency key is scoped to the workflow service. Reusing it within **24 h** returns the original run, even if the inputs differ. It does not affect retries, so side effects must still be safe to repeat (our outbox).
- ✅ Run statuses: pending, running, paused, suspended, sleeping, succeeded, failed, canceled.
- ✅ Inside a task, `ctx.run(task, …)` **always waits** for the result. There is no fire-and-forget from inside a task. 🟡 Workaround: call `new Render().workflows.startTask(...)` with `RENDER_API_KEY` from inside the task. That's what `runTurn` needs in order to enqueue the next task.
- ✅ Defaults: 2 h timeout per attempt (configurable from 30 s to 24 h), 3 retries with exponential backoff.

## R1: Long exec and reattach

- ✅ `sandboxes.exec(id, command)` returns an **AsyncGenerator** of `{type:"output", stream, data}` / `{type:"exit", exit_code}` and runs through `bash -c`. **No execution id and no reattach API.** A nonzero exit does not throw.
- ✅ "Disconnecting your client does not stop an executing command inside the sandbox."
- ✅ "A sandbox is considered idle if no command execution or file transfer is in progress." A held exec therefore keeps the sandbox awake. Detached background processes do not.
- ❓ Exec has no documented maximum duration. Only the sandbox's `timeoutSeconds` (default 24 h) applies.

**Effect on the design:** our design (driver writes `events.jsonl` first, the task follows it, and a retry runs `driver turn <n> --from <offset>`) matches exactly what the platform offers. One risk to test live: after a Workflow task crashes, the orphaned exec is still "in progress", so the sandbox stays awake until the turn ends. That's the behavior we want.

## R2: Images and snapshots

- ✅ Custom images: **imported OCI images from a registry** (`images.import({ name, source: "ghcr.io/…", registryCredentials? })`), linux/amd64 only. Render doesn't build Dockerfiles. We publish a public `ghcr.io/<owner>/factory-base` image (harness CLIs, ACP adapters, driver, report-mcp, pstack, playbooks), and onboarding imports it into the viewer's sandbox group.
- ✅ Snapshots: `snapshots.create({ sandboxId, kind: "filesystem" | "runtime", name, ttlSeconds })`.
  - Capture is asynchronous.
  - TTL defaults to 30 days, refreshes on each restore, and `0` means keep forever.
  - Restore with `create({ snapshotId | snapshotName })`.
  - Runtime snapshots restore only onto the same plan and in the same sandbox group.
- ✅ A restore inherits the source's network policy and timeouts unless they are overridden at create.
- ❓ Restore time: the blog says "under one second" to first command, and restore is "faster still". Not measured.
- ✅ There is no suspend or resume API. Suspension is automatic, and any exec or file transfer resumes the sandbox (within 30 days).
- ✅ Rate limits: create 100/min, exec 1000/min, snapshot 10/min.

**Warm snapshots:** use `kind: "filesystem"` and `ttlSeconds: 0`, and delete the previous snapshot ourselves.

## R8: Network policy

- ✅ `allow-all` (default), `deny-all`, or `allow-list` with `{ domain, protocol: "https" }` rules, up to 100. Wildcards only as the leftmost label.
- ✅ **No way to change the policy on a running sandbox** (no SDK method, no PATCH route). Set it at create or restore.
- ❓ wss through an allow-list (only matters for the future terminal).

## Credentials

- ✅ The SDK already exposes `sandboxes.credentials.create/get/list/update/delete`. Render injects these into matching outbound requests, so the sandbox never sees the secret. This is the Credential Brokering feature, which is **early access**. It's kept out of the starter template per the Render proposal, but it's a clean upgrade path: provider API keys could stop living in the sandbox.

## R3: The four agents over ACP

Client SDK: **`@agentclientprotocol/sdk`**. Pin it and speak protocol **v1** (v2 is preview).

| | Claude Code | Codex | Cursor | Grok Build |
|---|---|---|---|---|
| ACP entrypoint | `@agentclientprotocol/claude-agent-acp` (the Zed package was renamed; it bundles `claude`) | `@agentclientprotocol/codex-acp` (the Zed repo is archived; now built on Codex App Server) | `agent acp` | `grok agent --always-approve stdio` |
| MCP servers in `session/new` | ✅ stdio/http/sse, absolute `command` path | ✅ | 🟡 fixed per Cursor staff, with an earlier history of being silently ignored | 🟡 |
| Resume | ✅ `session/load` (replays history) | ✅ `session/load`, `session/resume` | ✅ `session/load` | ✅ `session/load`, stored in `~/.grok/sessions` |
| Cancel | ✅ | ✅ | 🟡 | 🟡 |
| No-prompt mode | ✅ `bypassPermissions`. **If running as root, it silently falls back unless `IS_SANDBOX=1` is set** | ✅ `INITIAL_AGENT_MODE=agent-full-access` | 🟡 `--force`. Web search always prompts, so the driver must auto-answer `request_permission` | ✅ `--always-approve` / `_meta.yoloMode` |
| Usage / cost | ✅ tokens + USD cost (`usage_update`) | 🟡 tokens only. We compute cost | ❓ none | ✅ tokens + `total_cost_usd` |
| pstack plugin | 🟡 via `_meta.claudeCode.options.plugins`, or by installing into `~/.claude` in the image | n/a | n/a | n/a |

**Effect on the design:**

- The driver always answers `session/request_permission` itself (allow inside `/workspace` and `/factory`). It never relies on a harness's bypass flag alone.
- It drains the replayed history after `session/load`.
- Cost is "unknown" for Cursor, and the dashboard says so.

## R4: Subscription logins without stdin

| Provider | API key | Subscription login | Headless? |
|---|---|---|---|
| Anthropic (Claude Code) | `ANTHROPIC_API_KEY` | `claude setup-token` creates a 1-year `CLAUDE_CODE_OAUTH_TOKEN` | ✅ The user runs it once on their own machine and pastes the token. No sandbox flow needed |
| OpenAI (Codex) | `CODEX_API_KEY` / `OPENAI_API_KEY` | `codex login --device-auth` creates `~/.codex/auth.json` (refreshes itself) | ✅ Device code works in a sandbox. It's **beta and must be enabled in ChatGPT security settings**. The file is copyable (docs say to `scp` it) |
| xAI (Grok) | `XAI_API_KEY` | `grok login --device-auth` creates `~/.grok/auth.json` | ✅ Device code. A stored session token beats the API key |
| Cursor | `CURSOR_API_KEY` | `agent login` (browser). The credential file is undocumented | ❌ **API key only** for now |

**Effect on the design:** "Connect account" has two kinds:

1. **Paste a token**: Claude.
2. **Device code in a short-lived sandbox**: Codex and Grok. Save the resulting `auth.json`, and write it back after each job, because tokens refresh.

Cursor offers only an API key. Update PRD §4.1 accordingly.

## Prior art: Render's own `software-factory` template

[render-examples/software-factory](https://github.com/render-examples/software-factory) ([template page](https://render.com/templates/software-factory)) already exists:

- A gateway Web Service verifies GitHub webhooks and starts Workflow tasks, using GitHub delivery ids as idempotency keys.
- The agent is a custom minimal loop (not a CLI) in a sandbox restored from a repo snapshot.
- GitHub App credentials and all GitHub writes stay on the Workflow host. The sandbox gets a read-only clone credential that is removed before the agent runs, plus the Anthropic key.

Related examples: [sandcastle-workflows](https://github.com/render-examples/sandcastle-workflows) runs the real Claude Code CLI in a sandbox with an imported Node 24 image and a Claude OAuth token. [vibe-coding-app](https://github.com/render-examples/vibe-coding-app) splits the build sandbox (npm only) from the publish sandbox (GitHub only). [codebase-researcher](https://github.com/render-examples/codebase-researcher) has an hourly cron that rebuilds snapshots.

**What it validates:** our security model (writes on the host, read-only clone in the sandbox) and the snapshot-per-repo approach are the patterns Render itself uses.

**What V2 adds beyond it:**

- real harnesses (four, over ACP) instead of a toy loop
- pstack playbooks
- Linear and Slack
- the job state machine, the outbox and crash recovery
- merge-when-confident with auto-revert
- teams and roles
- the takeover dashboard

## Still to verify live (needs a Render API key)

1. Bun as the Workflow start command, and the SDK socket under Bun.
2. Kill a Workflow task in the middle of an exec. The orphaned command keeps running, the sandbox stays awake, and the retry follows the log from its offset.
3. Image import of our base image, filesystem snapshot build, and restore time.
4. Each harness: one real turn through the driver with the allowlist on (finds missing egress hosts).
5. `startTask` idempotency key deduping, and `cancelTaskRun` on a running task.
6. wss under an allow-list (future terminal only).
