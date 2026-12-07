# V1 → V2 Port Map

Source: [ski043/marshal-factory](https://github.com/ski043/marshal-factory) (about 31k lines of TypeScript). For each V1 area: **Copy** (bring over almost unchanged), **Adapt** (keep the logic, change the I/O), **Rewrite** (same responsibility, new design), or **Drop**.

## Domain logic → `packages/core`

| V1 | Verdict | Notes |
|---|---|---|
| `lib/stages.ts` (`STAGE_TRANSITIONS`, `decideStage`) | **Copy** | Add a `ci_failed` cause (pr → implementing); drop the legacy `budget` cause. Takeover is a job flag, not a stage cause |
| `lib/merge-decision.ts`, `lib/assessment.ts`, `lib/trusted-checks.ts` | **Copy** | Autonomy levels unchanged. Default policy becomes `auto` |
| `lib/evidence.ts`, `lib/screenshots.ts` | **Adapt** | Evidence comes from driver events instead of hooks |
| `lib/recipe.ts` (`.factory/setup.json`) | **Copy** | Warm key logic unchanged. `UNMERGED_RECIPE_PATH` moves under `/factory` |
| `lib/conflicts.ts`, `lib/merge-comments.ts` | **Copy** | |
| `lib/stop.ts` | **Adapt** | Simpler: delete-the-sandbox counts as a confirmed stop |
| `lib/watchdog.ts` | **Adapt** | Runs in the reconcile cron. Skips jobs that are taken over |
| `lib/ticket-overrides.ts` | **Adapt** | Add Cursor and Grok to the Harness label group |
| `lib/factory.ts` (branch naming, `attemptBranch`) | **Copy** | |
| `lib/globs.ts`, `lib/repo-name.ts`, `lib/utils.ts` | **Copy** | |
| `lib/pricing.ts`, `lib/spend.ts` | **Adapt** | Fed by ACP usage events, per harness |
| `lib/codex-usage.ts` | **Rewrite** | Generalized into `connection_leases` for every subscription provider |

## Sources → `packages/sources`

| V1 | Verdict | Notes |
|---|---|---|
| `lib/sources/types.ts` (`SourceAdapter`, `SourceWebhook`) | **Copy** | The interface already fits. Add a GitHub-issues adapter |
| `lib/sources/linear.ts`, `lib/linear.ts` | **Copy/Adapt** | Write-backs move to the outbox |
| `lib/slack*.ts`, `app/api/slack/*` | **Adapt** | Routes move into `apps/web`. Actions call workflow triggers instead of runner intents |
| `lib/webhooks.ts`, `functions/ingest/` | **Rewrite** | Webhooks are Web Service route handlers. The Neon Function goes away |
| `lib/new-job*.ts` (dashboard form) | **Adapt** | Files into the chosen source (Linear or GitHub) or creates a dashboard-native job |

## Persistence → `packages/db`

| V1 | Verdict | Notes |
|---|---|---|
| `db/schema.ts` | **Rewrite** | Same core shape for `jobs`. New tables: `attempts`, `turns`, `outbox`, `connections`, `connection_leases`, `invites`. Drop `machines`, `intents`, `intent_receipts`, `codex_slot_leases`. See [architecture §4](../architecture.md#4-data-model) |
| `lib/migrate-guard.ts` | **Adapt** | Guards against migrating production from a preview. Keyed on Render service env instead of the Neon endpoint |
| `lib/outbox.ts`, `runner/outbox.ts` | **Rewrite** | One outbox for every external write |

## Execution → `apps/workflows`, `packages/sandbox`, `packages/driver`

| V1 | Verdict | Notes |
|---|---|---|
| `runner/index.ts`, `runner/queue.ts`, `runner/launch.ts`, `runner/lifecycle.ts` | **Rewrite** | Become Workflow tasks ([architecture §5.1](../architecture.md#51-workflow-tasks)) |
| `runner/sandbox.ts`, `lib/sandbox.ts`, `lib/modal-*.ts` | **Rewrite** | Render Sandboxes client wrapper |
| `lib/sandbox-image-build.ts`, `runner/base-image.ts`, `scripts/repo-image.ts` | **Adapt** | Become `buildSnapshot` with Render filesystem snapshots |
| `runner/onboarding.ts`, `lib/onboarding.ts`, `lib/repo-onboarding.ts`, `playbooks/onboarding.md` | **Adapt** | Same flow, new execution |
| `runner/merge-service.ts`, `runner/post-merge.ts`, `runner/merge-decision.ts` | **Adapt** | Become the `merge` and `postMergeWatch` tasks |
| `runner/reconcile.ts`, `runner/recheck.ts` | **Adapt** | Become the reconcile cron |
| `runner/heartbeat.ts`, `lib/machine.ts`, `lib/host.ts`, `scripts/install-runner.ts` | **Drop** | No Mac runner |
| `lib/t3-client.ts`, `lib/t3-state.ts`, `lib/t3-pairing.ts`, `runner/threads.ts` | **Drop** | Replaced by the driver and ACP |
| `lib/harness.ts` | **Rewrite** | Harness registry in `packages/harness` |
| `lib/worktrees.ts`, `lib/git-head.ts`, `lib/session-branch.ts` | **Adapt** | Run inside the sandbox through the driver |
| `lib/github*` usage in runner, `scripts/setup-github-app.ts` | **Adapt** | Manifest flow moves into the dashboard setup checklist |

## Agent side → `packages/report-mcp`, `playbooks/`

| V1 | Verdict | Notes |
|---|---|---|
| `mcp/factory-report.ts` | **Adapt** | Same tools (`report_stage`, question, assessment), plus `request_pr`. Writes to the driver's event stream instead of POSTing to ingest, so there's no ingest secret |
| `hooks/report.ts`, `hooks/verify.ts`, `hooks/budget.ts` | **Drop/Adapt** | Claude-only hooks don't fit four harnesses. Verification moves into the playbook and driver events. `budget` is dropped (it was already unused) |
| `playbooks/factory.md` | **Adapt** | Replace `gh` usage with `factory-report` tools. Remove T3 references. Keep the standing rules (report every stage, never ask in the thread, blocked means waiting) |
| `scripts/install-target.ts` | **Drop** | Nothing is installed into target repos. The MCP server and playbook ship in the sandbox image |

## Dashboard → `apps/web`

| V1 | Verdict | Notes |
|---|---|---|
| `app/(panel)/*`, `components/*` | **Adapt** | Board, list, job detail, inbox, repositories, settings carry over. Add Members, Connections, the takeover view and the Diff/Files/Command tabs |
| `lib/live-queries.ts`, `lib/events.ts` | **Rewrite** | SSE + KV instead of Neon Realtime |
| `lib/auth/*`, `proxy.ts` | **Rewrite** | Better Auth, roles |
| `lib/inbox*.ts`, `lib/archive*.ts`, `lib/notifications.ts` | **Adapt** | Actions trigger workflows |
| `lib/settings.ts`, `lib/repositories.ts` | **Adapt** | |

## Tests → `packages/testing` + `scripts/`

| V1 | Verdict | Notes |
|---|---|---|
| `scripts/*-regressions.ts` (about 60 files) | **Adapt** by area | Port with the module each one covers. Branch-per-run Postgres becomes a disposable database |
| `scripts/fixtures.ts`, `scripts/fake-modal.ts` | **Rewrite** | Fake sandbox and fake ACP agent |
| `lib/test-mode.ts` | **Copy** | |

---

# Borrowed from Render's `software-factory` template

Source: [render-examples/software-factory](https://github.com/render-examples/software-factory), MIT, © 2026 Render Services, Inc. Reviewed at commit `21ce196`.

## Attribution rules

- Every file copied or closely adapted keeps a header: `Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), <path>@21ce196`.
- `THIRD_PARTY_NOTICES.md` at the repo root carries their full MIT license text.
- The README credits the template in an "Acknowledgements" section. The video credits it too.
- We copy at a pinned commit. We don't track their repo; changes are pulled in by hand when they're worth it.

## What we take

| Their file(s) | Verdict | Where it goes in V2 | Why |
|---|---|---|---|
| `app/agent-runs/relay.ts` (`LineRelay`, `followRun`) + `sandbox/run-agent.sh` | **Copy** | `packages/sandbox`, driver launcher | Exactly our turn-reattach design (R1): output goes to a root-owned file and to stdout, and the host follows the file from its byte offset. Non-ASCII is escaped so byte offsets match the decoded output |
| `app/db/store.ts`, `read.ts`, `projections.ts`, `migrate.ts` (append-only event log, per-stream versions, `expectedVersion`, `VersionConflict`, projections updated in the same transaction, rebuild by replay) | **Adapt** | `packages/db` | Replaces our plain `events` table plus "`decideStage` in a transaction". Fencing by stream version makes "one run owns a job" a database guarantee |
| `app/runs/thread.ts`, `run.ts`, `status.ts` (thread ownership, displacing stale traces, cancel-and-cleanup with unconfirmed states) | **Adapt** | `apps/workflows` job ownership | The hard concurrency cases (two triggers at once, stale child runs) are already worked out. Their "thread" maps to our job attempt |
| `app/gateway/signature.ts`, delivery recording in `state.ts`/`routes.ts` | **Adapt** | `apps/web` webhook routes, for GitHub; same pattern for Linear and Slack | Deliveries and their routing decisions are stored. A redelivery replays the decision. The delivery id is the Workflows idempotency key |
| `app/gateway/hub.ts`, `live.ts`, `stream.ts` (one `LISTEN` connection per instance, notify wakes readers who read from their own cursors, 5 s poll backstop, streamed text over `NOTIFY` and never stored) | **Copy** | `apps/web` live feed | Simpler than KV pub/sub for the event feed, with the same guarantee (a missed notify costs latency, never an event). Key Value keeps leases, locks and rate limits |
| `app/sandbox/sandbox.ts`, `client.ts`, `egress.ts`, `verify.ts`, `shell.ts` | **Copy/Adapt** | `packages/sandbox` | Render SDK wrapper, egress rules, `shq` quoting, runtime checks |
| `app/sandbox/snapshot.ts`, `app/workflows/refresh-snapshot.ts`, `sandbox/lockfile-hash.sh`, `install-tools.sh` | **Adapt** | `buildSnapshot` | Snapshot-per-base-push, bundle-hash swap on restore, reinstall when lockfiles change. Merged with V1's `.factory/setup.json` recipe |
| Sandbox start sequence: read-only fetch token → remove → verify removed; unprivileged runner user (`as-runner.sh`); root-owned read-only driver bundle | **Copy** | `ensureSandbox` | Better than my plan of a 1 h fetch token left in place |
| `sandbox/collect-changes.sh` + `app/github/git-data.ts` (bounded candidate tree out of the sandbox, host writes it with the Git Data API, deterministic branch, refuses to overwrite human commits) | **Adapt** | `openPr` | Replaces my git-bundle download. The host never runs `git push`, and the output is checked against limits |
| `app/github/markers.ts` | **Copy** | `packages/github` | Hidden markers so we update our own comments and PRs instead of duplicating them |
| `app/github/auth.ts`, `client.ts`, `request.ts` | **Adapt** | `packages/github` | App auth and installation tokens. Merged with V1's merge/revert code |
| `app/runner/core/protocol.ts`, `kernel.ts` (versioned host↔runner contract: JSON on stdin with the key on the first line, JSONL events out; kernel owns limits and the submission) | **Adapt** | `packages/driver` | Shape for our driver contract. Our driver speaks ACP to the agent, but the host↔driver protocol borrows this versioning and the kernel idea |
| `app/runner-bundle/` (esbuild bundle of the runner) | **Copy** | driver build | One-file driver, hash-checked on restore |
| `scripts/doctor.ts`, `preflight.ts`, `setup-github.ts`, `setup-render.ts` | **Adapt** | setup checklist + `bun run doctor` | Ideas for the dashboard checklist and a CLI doctor |
| `tests/` patterns (fakes for Render and GitHub, Postgres-backed tests) | **Adapt** | `packages/testing` | Alongside V1's regressions |

## What we deliberately don't take

| Theirs | Why not |
|---|---|
| Pi SDK harness with factory-only tools, read-only shell, no `AGENTS.md`/skill discovery | V2 runs real CLIs with full autonomy in the sandbox, plus pstack and playbooks. Our safety comes from the sandbox boundary, egress rules and host-side writes, not from limiting the agent's tools |
| Label-as-command flow (triage → spec → spec-approved → draft PR → review) | V2 uses V1's stage pipeline through to merge. A "spec first" mode could come later as a per-repo option |
| GitHub comments as the only UI | V2 has the dashboard |
| "No sweeper" | We keep a reconcile cron, because Linear and Slack have no redelivery and takeover leases expire |
