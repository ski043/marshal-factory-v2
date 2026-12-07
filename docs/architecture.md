# Software Factory V2: Architecture

Companion to [prd.md](../prd.md). This document says how V2 is built. Library choices are in [tech-stack.md](tech-stack.md), and V1 reuse is in [v1-port-map.md](archive/v1-port-map.md).

Status: living reference. Last verified against the code on 2026-12-07.

## 1. Platform constraints that shape the design

From Render's Sandboxes and Workflows docs (public beta, checked 2026-11-23):

| Constraint | Consequence |
|---|---|
| Sandboxes accept **no inbound connections** (no ports, URLs, SSH or tunnels) | Nothing connects into a sandbox. All control goes through `exec` and the file transfer API, started by our services |
| `exec` streams stdout/stderr and an exit code. There is **no stdin and no PTY** | The agent can't be driven over stdio from outside. An in-sandbox **driver** owns the agent's stdio (§6) |
| A command keeps running when the `exec` client disconnects, and keeps the sandbox awake past its idle timeout (measured: [spike 02](archive/spikes/02-live-results.md)) | A crashed Workflow task can reattach to a running turn by following its log file |
| Background processes don't keep a sandbox awake. Suspension freezes them, and they resume on the next exec (measured) | The driver runs detached, and the Workflow task holds a `follow` exec on its log in 10-minute segments, which keeps the sandbox awake while the turn runs |
| Auto-suspend when idle (default 15 min). Files survive. Resumable for 30 days | Waiting jobs cost nothing. Session state on disk survives |
| Runtime and filesystem snapshots | Warm image per repo = a filesystem snapshot, restored per job |
| Egress allowlist (≤ 100 hosts, HTTPS only when set) | Every host a harness or recipe needs must be listed |
| Workflow tasks: up to 24 h per attempt, automatic retries, **no pause or signal primitive**. A `SIGKILL`ed attempt is retried about 4 s later; a cancelled run is not; a deploy leaves a running attempt on its old code to the end (measured, step 5) | One Workflow run per agent turn. "Waiting for a human" is the absence of a run, not a run that blocks. `reviveTurn` starts the next run generation for a turn whose run is gone |
| Env vars in a sandbox are readable by any code in it | Only the repo's own check secrets go in. Model keys, GitHub write access and the DB never do. The agent reaches the model through the factory's proxy with a per-turn token (§8) |

## 2. Components

```
                ┌───────────────────────── Render ─────────────────────────────┐
 GitHub ────▶ Web Service (Next.js)  ── trigger runs ──▶  Workflow service     │
                │  dashboard, API, webhook,                pipeline tasks       │
 Browser ◀─SSE──│  SSE, auth                                    │               │
                │      │      ▲                                 │ exec / files  │
                │      ▼      │ LISTEN/NOTIFY                   ▼               │
                │  Postgres ──┘                         Sandbox (one per job)  │
                │      ▲                                  driver ⇄ agent (ACP) │
                │      └─────── Cron Job (starts reconcile every minute)       │
                └──────────────────────────────────────────────────────────────┘
```

| Component | Render type | Responsibilities |
|---|---|---|
| **web** | Web Service (always on) | Dashboard UI; REST/server actions; the GitHub App webhook receiver (`/api/github/webhook`); SSE live feed; Better Auth; triggering Workflow runs; reading a sandbox for the Diff and Files tabs through `Lens`, three typed reads that change nothing (§6.2); the model proxy at `/api/llm` (§8) |
| **workflows** | Workflow service | Every pipeline task (§5.1): the job reactor `advanceJob` (PR loop, merges, reverts, stops, retries), agent turns, `openPr`, base snapshot builds, subscription logins, and the Command box's `runCommand` |
| **reconcile** | Cron Job (every minute) | Starts the `reconcile` workflow task, which kicks jobs whose wake is due, abandons stuck base snapshot builds, starts a base snapshot build when none is ready, sweeps sandboxes no job owns (every 10 minutes) and prunes `task_attempts` (hourly) |
| **db** | Render Postgres | All durable state (§4), and the `events` NOTIFY channel for live updates (§7) |
| **sandbox** | Render Sandbox | One per job attempt, plus short-lived ones for base snapshot builds and subscription logins |

The rule from V1 still holds: **one component writes to the outside world.** GitHub writes (push, PR, merge, revert, close, comments) happen only in Workflow tasks, as effects (§5.4). The web service records intent and starts runs. It never merges or pushes itself.

## 3. Monorepo layout

```
apps/
  web/            Next.js dashboard + API + webhooks
  workflows/      Render Workflow service: task definitions
  reconcile/      Cron entrypoint (thin; starts the reconcile workflow task)
packages/
  core/           Pure domain: stages, job and turn steps, effects, merge decision, recipe, assessment, ids, the harness registry (harness.ts)
  db/             Drizzle schema, migrations, the event store and projections, queries
  sandbox/        Render Sandbox client wrapper: exec, files, snapshot, network policy; the Workflows task starter
  driver/         In-sandbox driver and the report MCP server (two bundles, uploaded per turn), plus DriverHost for the Workflow side
  github/         GitHub App client: tokens, push through the Git Data API, PRs, checks, merge, revert, webhook verification
  events/         Event specs (each tagged with its stream kind), the registry, and the driver's line codec
  sources/        Job intake (`intake`), and the seam a job source plugs into: `SourceAdapter` in, `SourceLink` out
  testing/        Fakes for GitHub, the sandbox and the ACP agent; Postgres and Redis test containers; fixtures
render.yaml
```

`core` imports nothing from the others and has no side effects. Everything with side effects takes its dependencies as arguments, so the fakes in `testing/` can stand in for them (V1's `*-deps.ts` pattern).

### Job sources

Job ids carry a source (`dashboard`, `github`, `linear` or `slack`, `SOURCES` in `packages/core/src/ids.ts`). The dashboard form and GitHub issues create jobs today.

Every job enters through `intake` in `packages/sources` (`@factory/sources`). It refuses a repo that is not registered and enabled (`repo_unavailable`), claims the job with `claimJob`, and then starts the first turn or kicks the reactor. A failed start is logged, not thrown: the claim stands, and the reconcile cron or the job's wake row recovers it. A source other than the form gets the `claude` harness and no model. The New job form's `startJob` calls `intake`. The form keeps its own check that the harness is connected, because that is form UX.

A source thread lives in the job id, so it is never stored. `SourceRef` in `packages/core/src/source-ref.ts` maps a GitHub issue to the job `github:<owner>/<name>#<number>` (`jobIdOf`) and back (`sourceRefOf`).

The package also declares the seam a source plugs into.

- `SourceAdapter` (`@factory/sources`) is the inbound half. It parses one verified delivery into one `SourceEvent`: `file`, `stop`, `answer` or `ignore`. It is pure, so the web app can run it.
- `SourceLink` (`@factory/sources/link`) is the outbound half. It verifies who may act on a thread, reads the thread, and posts comments by marker. A source with a polling backup also scans for missed events. It needs source credentials, so only Workflow tasks build one. Lint bans `@factory/sources/link` in `apps/web`.
- `ingest` (`@factory/sources/link`) applies one `SourceEvent`. It is the only code that turns a source event into a claim or a refusal.

#### GitHub issues

Adding the `factory` label to an issue files it as a job in the issue's own repo. The task is the issue's title and body. Removing the label or closing the issue stops the job. A reply on the issue answers the job's open question. The factory comments on the issue when it takes the job, when it asks a question, and when the job fails.

1. The webhook records the `issues` or `issue_comment` delivery, parses it with `githubIssues`, and asks `admits` whether the event needs a task: a label on an issue with no job, a stop for a running job, or a reply to a waiting one. If it does, the webhook starts `ingestSource` after the response, under the key `ingest:github:<delivery id>`. The delivery's verdict says what happened, such as `filing acme/web#42`, `stopping acme/web#42` or `ignored: other label`. A start that fails is logged, and the event applies only if the issue changes again.
2. `ingestSource` reads the issue again. It claims nothing when the issue is closed or no longer has the label, so a late or out-of-order delivery cannot file a withdrawn issue. The task text comes from this read, not from the delivery.
3. It refuses a repo that is not registered and enabled, and a person who may not file. Each refusal is one comment on the issue, found again by its marker and edited on a repeat. A refusal creates no job.
4. Otherwise it calls `intake` as the person who added the label.

Who files:

- A GitHub user whose account is linked to a factory principal acts as that principal (`user:<id>`). Today that is only the owner.
- Anyone else acts as the GitHub actor `github:<numeric id>/<login>` with the `member` role. The activity log shows them as `@login`. A GitHub actor never takes over a job.
- Either way, the person needs `write`, `maintain` or `admin` on the repo (`role_name` from `GET /repos/{r}/collaborators/{login}/permission`). Triage can add a label, but a filed job pushes code and may merge.

Stopping from the issue:

- `githubIssues` maps the label removed and the issue closed to a `stop` event. `admits` passes it only for a job that is neither failed nor merged, so "Fixes #42" closing the issue after the merge does nothing.
- `ingestSource` reads the issue again and stops nothing while it is open and labeled, so a removal delivered after the label came back is dropped. It records a `stop` intent as the person who removed the label or closed the issue, with reason `source` and the request id `uuidOf("stop", job, attempt)`. GitHub already required triage for the label and triage or authorship to close, so a stop reads no permission. The control file is a `stop`, and the stop ladder and `stopKey` dedupe a repeat.

Answering from the issue:

- `githubIssues` maps a new comment by an `OWNER`, `MEMBER` or `COLLABORATOR` to an `answer` event. Anyone else's comment, a bot's comment (including the factory's own notes) and an edited comment are ignored. `admits` passes an answer only while the job waits.
- `ingestSource` drops a reply written before the question was asked (`jobs.question.asked_at`), and a reply by someone without repo `write`, `maintain` or `admin`. It reads the reply with `parseAnswer` (`packages/core/src/questions.ts`): quoted lines are skipped, a first line of `2`, `2.` or `2) a note` picks option 2, a first line equal to an option picks it, and anything else is free text. It records an `answer` intent with the request id `uuidOf("answer", <owner>/<name>#<number>, <comment id>)`. The first answer wins, from the dashboard or the issue.

Notes on the issue are the `source_note` effect (see 5.4). `decideSourceNotes` plans the claim note once per job, a note for each question while the job waits, with its options numbered, and a note for each failure unless a person stopped the job. A note posts while a person has taken the job over. One that gives up after its retries never blocks the job. The claim note links the job page through `FACTORY_PUBLIC_URL`.

A label on a pull request, any other label, a bot's label or close, and a comment on a pull request do nothing.

## 4. Data model

The main tables only. Column-level detail lives in `packages/db/src/schema.ts`. Ids are text, and prefixed ids (`job_…`, `run_…`) are used wherever there is no natural key.

| Table | Purpose | Key columns |
|---|---|---|
| `users`, `sessions`, `accounts`, `verifications`, `passkeys` | Better Auth and its passkey plugin | Better Auth's own schema, plus `users.github_login`. `accounts` is unique on (`user_id`, `provider_id`), so a user has one GitHub account |
| `owner_binding` | The GitHub account the owner login is bound to (one row) | `github_id`, `github_login` (the configured login it was bound under), `bound_at` |
| `members` | One seat per invited GitHub login, a projection of its `member:<login>` stream (§9) | `login` (lowercase, pk), `state` (`invited`, `active` or `removed`), `github_id` (unique among active seats), `github_login`, `token_hash` (sha256 of the open invite token), `expires_at`, `invited_by`, `invited_at`, `joined_at`, `removed_at`, `version` (the stream version a change is appended against) |
| `github_app` | The one GitHub App, from the manifest flow (one row) | `app_id`, `slug`, `html_url`, `owner_login`, `client_id`, `secrets` (client secret, webhook secret and private key, sealed together). The first App saved stays |
| `repos` | Repos the factory works in. Primary data, not a projection, so `db:rebuild` keeps it, and `jobs.repo` references `full_name` | `full_name`, `enabled`, `autonomy` (`off`, `trial` or `auto`, default `auto`), `created_at`. The New job form offers the enabled repos, and a job takes its merge autonomy from its repo's row |
| `base_snapshots` | One row per base snapshot build | `id` (`base_<uuid>`, also the builder sandbox's name), `provision_hash`, `status` (`building`, `ready`, `failed`, or `gone` once Render no longer has the snapshot), `sandbox_id`, `sandbox_group_id`, `snapshot_id`, `error`, `started_at`, `finished_at`, `retired_at`. The current base snapshot is the newest `ready` row for the shipped script's hash in the sandbox group job sandboxes run in, because Render restores a snapshot only inside its own group |
| `connections` | One credential per provider | `provider` (`codex`, `cursor` or `grok`; pk), `method` (`api_key` or `subscription`), `secret` (sealed), `hint`, `updated_at`, `updated_by` |
| `connection_logins` | One row per subscription login run by `connectLogin` | `id`, `provider`, `state` (`starting`, `waiting`, `approved`, `failed`, `expired`, `cancelled`), `url`, `user_code`, `expires_at`, `error`, `sandbox_id` |
| `jobs` | One per ticket (V1 shape) | `id` = `source:external_id`, `key`, `source`, `title`, `task`, `repo`, `stage`, `stage_at`, `stage_event_id`, `attempt`, `harness`, `model`, `question`, `stop_requested_at`, the PR's `pr_number`, `pr_url`, `pr_head`, `pr_state`, `pr_head_owned`, `pr_mergeable` and `checks`, the loop's `rounds`, `decision` and `merging`, plus `retry` (the open retry request), `dismissed_item`, and the takeover's `driver`, `driver_since` and `driver_active_at` |
| `attempts` | One per attempt of a job | `job`, `n`, `sandbox_name`, `sandbox_id`, `snapshot_id`, `workspace_path`, `base_sha`, `session_id`, `keep_until` (a failed attempt's sandbox is kept until then, 3 days by default). Attempt n + 1 works on the branch `factory/<key>-a<n+1>`, and its retry note and failure live on its `attempt.started` fact |
| `turns` | One per agent turn | `id`, `job`, `attempt`, `n`, `kind` (`start`, `answer`, `steer`, `ci_fix`, `conflict`, `changes`), `prompt`, `model`, `state` (`pending`, `running`, `done`, `cancelled`, `failed`), `run_id`, `generation`, `deadline`, `session_id`, `session_cost_usd`, `outcome`, `last_seq`, `cost_usd`. There is no log offset: the read cursor is the head of the `turn:<id>` stream |
| `llm_calls` | One row per model call the proxy forwards (§8). Primary data, not a projection, so `db:rebuild` keeps it | `id`, `turn_id` (no foreign key: the rebuild truncates `turns`), `endpoint`, `model`, `cost_nano_usd` (the reserve while open, the measured cost once settled), `usage`, `end_reason`, `upstream_status`, `started_at`, `settled_at` |
| `llm_closed_turns` | Turns whose model access `end_turn` has closed (§8). Primary data, not a projection | `turn_id` (pk, no foreign key), `closed_at` |
| `events` | Append-only event log, in streams | `seq`, `stream`, `stream_version` (unique per stream), `job`, `type`, `version`, `source`, `idempotency_key` (unique, so a repeated append is skipped), `payload`, `created_at` |
| `job_wakes` | When `advanceJob` should next run for a job; the reconcile task kicks the due ones | `job` (pk), `wake_at`, `hinted_at`, `version` |
| `task_attempts` | Counts the attempts of each Workflow run, pruned hourly | `run_id` (pk), `attempts`, `started_at`, `last_at` |
| `merges` | Every merge of a job's PR, by the factory or a human, and its post-merge watch | `job`, `attempt`, `number`, `sha`, `via` (`human` or `factory`), `head_sha`, `main_before`, `watch_state`, `revert_number` |

**Event log (adopted from Render's template, `app/db/store.ts`):** `events` is append-only and organized in streams (`job:<job>`, `attempt:<job>#<n>`, `turn:<id>`, `command:<job>#<n>:<id>`, `delivery:<source>:<id>`, `member:<login>`, see `packages/db/src/streams.ts`). A GitHub webhook delivery is recorded on its `delivery:github:<id>` stream, not in a table of its own. Each append takes the stream's next version and can require an `expectedVersion`. A `VersionConflict` means someone else acted first. Tables such as `jobs`, `attempts`, `turns` and `members` are **projections**, updated in the same transaction as the append, and `bun run db:rebuild` recreates them by replaying the log. Ownership of a job attempt is fenced by its stream version, so two Workflow runs can never both drive it.

**What needs a human, and who did what, are not tables.** The inbox is `inboxOf(cards, now)` in `core/inbox.ts`, a pure function of the board's cards. `jobs.dismissed_item` holds the one item key a person dismissed, so a new head or a new failure is a new item. A `failed` item leaves the inbox 7 days after the failing move (`INBOX_FAILED_MAX_AGE_MS`), and the job stays on the board. The activity log is a fold over the facts that carry `by` (`HUMAN_TYPES`), read through the partial index `events_activity` by `listActivity`. It lists job facts and seat facts (`member.invited`, `member.joined`, `member.removed`); an entry's subject is the job, or the login for a seat fact. `member.joined` is recorded before its user exists, so its actor is the GitHub login. Each new fact's `by` is an `ActorId` (`user:<id>` or `factory`). Facts stored before Phase 3 carry a GitHub login, which `resolveActors` shows as written ([Phase 3 contract](archive/phase-3-contract.md) §4 and §5).

**The one invariant:** `jobs.stage` changes only through `decideStage()` in `core` (V1's `STAGE_TRANSITIONS`, plus a `ci_failed` cause for the CI-fix loop; takeover is the `jobs.driver` column and a filter on the reactor's steps, not a stage move, see §5.5). Each change is applied in the same transaction that inserts its `events` row. The caller runs `decideStage()` and appends `job.stage_changed` only on `apply`; the `jobs` projection applies that event as a fact and never decides again, so a replay reproduces the same rows.

## 5. Job lifecycle

### 5.1 Workflow tasks

Tasks are small, single-purpose, and safe to retry. Each one starts by loading the job and checking that the work is still needed, so a retry or a duplicate trigger does nothing.

| Task | Triggered by | Does |
|---|---|---|
| `claimJob(draft)` (a `packages/db` function, not a task) | webhook, dashboard form, reconcile poll | Insert-or-ignore the job, create attempt 1 and its first turn, with every id derived from the draft. The caller then dispatches the first turn, which starts `runTurn` under the key `runTurn:<turn>:<generation>`, or kicks `advanceJob` when the job must wait for a slot |
| `attachSandbox` and `prepareWorkspace` (steps of `runTurn`, not tasks) | `runTurn` | Record the attempt's deterministic sandbox name **before** create, so a crash can never leave one we can't find: the next run lists by name and adopts it. Create from the base snapshot (later the repo's warm snapshot) with the job's allow-list. When two runs both create one, the fenced `sandbox.attached` picks the winner and the loser terminates its own. Then install the driver and prepare the checkout |
| `runTurn(turnId)` | claim, answer, steer (a hand back with a note or after commands is a steer), CI failure, conflict, review | See §5.2 |
| `reviveTurn(turnId)` | the job page's Resume button, the reactor's `revive_turn` step, by hand | If the turn is not terminal and its last run is gone (failed or cancelled), dispatch the next generation. Safe to call any time |
| `revivePr(turnId)` | by hand (an ops task) | If the turn ended done, its last report is not `waiting`, it has no open PR, its latest `pr.failed` (if any) is retriable and its last openPr run is over, dispatch openPr again under `openPr:<turn>:<generation>`. The job page's Retry PR calls it too. |
| `smokeTurn`, `auditTurn` | live checks | Claim a dashboard job for a prompt and dispatch it; compare a turn's sandbox log with its stream and its facts |
| `openPr(attemptId, request)` | the agent's `request_pr` tool event | Collect a bounded candidate tree from the sandbox (`collect-changes.sh`), write it with the Git Data API on the deterministic branch (refusing to overwrite human commits), open or update the PR, record `pr_url` and `pr_head`. Adopted from Render's template |
| `advanceJob({ job })` | a job wake: a claim, a recorded fact, a GitHub webhook, or the reconcile task when `job_wakes.wake_at` is due | The job reactor. A loop that loads the job's progress, asks `nextJobStep` (pure, `packages/core/src/job-steps.ts`) for one step, does it and records one fact, up to 20 steps per run. The steps dispatch and revive turns and PRs, observe the PR and main, request loop turns (`ci_fix`, `conflict`, `changes`), decide the merge, perform effects (merge, revert, PR comments, close a superseded PR; §5.4), deliver stop and interrupt controls, open retry attempts, release sandboxes, and dispatch commands. It ends on a `wait` step, which sets the next wake |
| `runCommand(command)` | the reactor's `dispatch_command` step, after a `command.requested` intent from the Command box | Runs one command in the attempt's checkout through `driver.mjs exec-command`, as the agent's uid, with `PATH` and `HOME` only, 120 s and 256 KiB of output. Output is cleaned and scrubbed before it is stored on `command:<id>`. Never retried: a killed run ends `lost` (§5.5) |
| `buildBaseSnapshot()` | the `reconcile` task when the shipped script's hash has no `ready` and no `building` row in the target group, under the key `buildBaseSnapshot:<hash12>:<group>:<rows>:<hour>`, where `<rows>` counts that hash and group's `base_snapshots` rows and `<hour>` is the tick's hour since the epoch. A repeated tick in the same hour reuses the key until the build writes its row, and every settled build moves the key on. A run that dies before it writes its row is started again the next hour. Reconcile stops after 3 failed builds in a row since the last `ready` or `gone` one. The owner then sees the error on the dashboard home and can press Build again, which starts the task under `buildBaseSnapshot:again:<newest row id>` | Resolve the target sandbox group (`RENDER_SANDBOX_GROUP_ID`, or the workspace's default group). Take a Postgres session advisory lock for the script's sha256 and that group on a connection of its own, so builds of one hash in one group run one at a time: a second concurrent call waits, then finds the first one's snapshot ready. Postgres drops the lock when its holder's connection dies, so a `building` row found under the lock belongs to a dead attempt, whatever its age. Then return the ready `base_snapshots` row for the script's sha256 in that group if Render still reports its snapshot `available`. A snapshot Render answers 404 for, or reports `failed`, retires its row as `gone`, and the build goes on. Any other API error fails the task and leaves the row `ready`. Otherwise mark any `building` row for that hash and group `failed` as abandoned, terminate the builder sandboxes named after it, write a new `building` row, create a builder sandbox named after it in the target group under the install-time allow-list (npm, GitHub, Debian), store its id as soon as create returns, run `base.sh install` and `base.sh verify` (pinned Bun, `claude-agent-acp`, ACP SDK, `runner` user, `/workspace`, `/opt/factory`), capture a filesystem snapshot that never expires, mark the row `ready` or `failed`, and terminate the builder either way |
| `connectLogin(input)` | Connections → Connect account | Short-lived sandbox runs the provider's login, the device code goes to the browser, and the resulting credential files are saved encrypted (§8) |
| `reconcile({ at })` | the cron, once a minute, keyed by the minute | Kicks `advanceJob` for up to 40 due wakes, abandons stuck base snapshot builds, starts `buildBaseSnapshot` when the current base snapshot is missing (`baseBuildState` in `packages/core/src/base-build.ts`), sweeps orphan sandboxes every 10 minutes, and prunes `task_attempts` hourly (`apps/workflows/src/reconcile/reconcile.ts`) |
| `ingestSource({ delivery, event })` | the GitHub webhook, for an issue event that `admits` passes | Runs `ingest` (`@factory/sources/link`): for a label, reads the issue again, then refuses with one marked comment or claims the job through `intake`; for a stop or an answer, checks the issue or the replier and records the intent through `submitIntent`. Every step dedupes, so it retries up to 3 times |
| `configureWebhook()` | the Configure webhook button on `/setup/github-app` | Generates a new webhook secret, points the App's webhook at `<public URL>/api/github/webhook` (§10), and stores the secret sealed |

### 5.2 One agent turn

```
runTurn(turnId)                       loop: load the facts, nextTurnStep (pure, core), do one step, record one fact
  reserve_sandbox    sandbox.reserved { name }                      before create
  attach_sandbox     adopt by name or create; sandbox.attached { sandbox_id }
  prepare_workspace  install the driver; scratch or cloned checkout; workspace.prepared { base_sha }
  start_turn         upload input.json; turn.started { deadline = now + 3 h }
  follow             exec: driver start <turn>   (idempotent: one detached driver per turn, ever, claimed with link(2))
                     exec: driver follow <turn> --after <stream head> --max-ms 600000, in 10-minute segments
                     each line seq → turn:<id> at version seq, key turn:<id>#<seq>, batched per transaction,
                     with the stage effects of the rows inserted (stage report → moveStage → decideStage, at the row's DB time)
  end_turn           turn.ended { outcome, last_seq, cost_usd = the proxy's ledger sum }; a failing outcome moves the job to failed (turn_failed)
  dispatch_pr        a done turn whose last report is not waiting: startTask openPr under key openPr:<turn>, then pr.dispatched
  finished           return
```

The driver runs detached and writes every event as a numbered line of `/opt/factory/turns/<turn>/events.jsonl`; `follow` is a separate, pure viewer. The log file is the source of truth, and `exec` is only a way to watch it. That's what makes reattaching after a crash cheap and exact (measured in the step 4 live check: an aborted follow and a reattach from the last printed seq gave seq 1..N with no gap and no duplicate). The turn stream's head is the only cursor, so a retried, revived or zombie run resumes from the database, never from the sandbox. Step 5 measured it on Render: a run `SIGKILL`ed right after committing seq 20 was retried and resumed from head 20, a cancelled run was revived from head 8, and in both the stream equalled the log line for line ([spike 02, S6](archive/spikes/02-live-results.md)).

### 5.3 Waiting, answers and steering

- **Waiting:** the agent calls `report_stage(waiting, question)` and ends its turn. No run is active, so the sandbox auto-suspends.
- **Answer:** an answer on the job page records an intent that adds a `turns` row (`kind: answer`, deduplicated by the reply id), and the reactor dispatches `runTurn`. `attach_sandbox` resumes the suspended sandbox, and the driver continues the session.
- **Steer while a turn runs:** the reactor's `deliver_control` step uploads `/opt/factory/turns/<turn>/control/<id>.json` (`{type: "steer", message}`) through the file API. The driver sees it, sends ACP `session/cancel`, waits for the turn to stop, and starts the next prompt in the same session with the message. Both prompts belong to the same `runTurn` from the Workflow's point of view, and the turn records both inputs.
- **Interrupt:** the same mechanism with `{type: "cancel"}`. The turn ends as `cancelled`, and the job stays in its stage.

### 5.4 Effects

Every GitHub write the reactor makes is an `Effect` (`packages/core/src/effects.ts`): `merge_pr`, `revert_pr`, `merge_revert`, `pr_comment`, `close_pr` or `source_note`, each with an id derived from its cause. There is no outbox table. The reactor's `perform_effect` step (`apps/workflows/src/job/perform.ts`) records `effect.started` on the job stream with a 5-minute lease, does the call, and records `effect.finished` or `effect.failed` (`packages/db/src/effects.ts`). A failure retries with backoff from 30 s up to 15 minutes, 6 attempts in all, then gives up. A retried run finds the effect `done` and does nothing. A comment is found again by its marker. A `source_note` searches the issue only for comments updated since a minute before the effect first started, so a replay finds its own note on a thread past one page of 100 comments.

### 5.5 Takeover

[The Phase 3 contract](archive/phase-3-contract.md) §3 and §6.5 are the specification. Built in P3-8 and P3-9:

- **One driver per attempt, no lease.** A take over and a hand back are `driver.changed` facts that `recordIntent` writes under the `jobs` row lock. `jobs.driver` projects the current driver, and a new attempt has none. A forgotten hold stays until someone hands back; after 4 hours the inbox shows it as `held_idle`.
- **Takeover is a filter, not a state change.** No stage moves and no turn is cancelled. While a job is held, `nextJobStep` returns no step whose `originOf` is `factory` (loop turns, the automatic merge, status comments), and `requestTurn` refuses a factory turn. Steps the world or a human caused still run: a stop, PR settlement, liveness revival and a finished turn's PR.
- **A take over waits for an open merge.** While `jobs.merging` is set, a take over is refused `merging`, and Stop is offered.
- **The Command box.** The driver, or anyone on a failed attempt's kept sandbox, runs one command at a time through the `runCommand` task. A command never runs beside a live turn or an `openPr` run, and runs at most once.
- **Hand back.** A hand back with a note, or after any command no turn has pushed yet (`commandsUnpushed > 0`, whether or not it changed files), writes one steer in the same transaction. Its turn pushes any edits through the usual `openPr`, and the automatic merge waits until that turn's PR settled. A person's hand back is refused while a command runs. A member's removal hands back anyway (§9): its steer also names the running command, and the reactor runs the steer's turn only after the command ends.
- **Only a seated member takes over.** A member's take over locks their active seat (`members` row, `for share`) before the job row, the order a removal locks them in, and is refused `role` without one. So a take over and a removal of the same member serialize, and a removed member never ends up driving.

### 5.6 Retry job

A failed job gets a new attempt on a fresh branch (`factory/<key>-a2`, up to 5 attempts). The owner's `retry_job` intent records `attempt.retry_requested`. The reactor closes the earlier attempt's open PR with a "superseded" comment, then `openAttempt` writes `attempt.started`, the move `failed → queued` (cause `retry`) and the wake in one transaction. Every fold reads only the current attempt's facts, so an attempt's spend counts only its own turns. A refused close (a human pushed to the branch, or GitHub said no) ends the request with `attempt.retry_refused`, and the job stays failed. The earlier attempt's sandbox is kept until its `keep_until` for the Diff, Files and Command tabs, and only the sweeper releases it ([Phase 3 contract](archive/phase-3-contract.md) §0 and §2).

## 6. The sandbox driver

Two bundles, `driver.mjs` and `report-mcp.mjs`, built by `bun run build:driver` and uploaded content-addressed to `/opt/factory/driver/<sha12>/` by `DriverHost.install`, so a driver change needs no new base snapshot. The base snapshot carries the harness CLIs, Node and the `runner` user. [The turn contract](turn-contract.md) §2 and §3 are the full specification.

### 6.1 Layout inside the sandbox

```
/opt/factory/                     root-owned; the agent (runner) can read but not write
  driver/<sha12>/driver.mjs, report-mcp.mjs
  turns/<turnId>/
    input.json                    TurnInput, uploaded by the host
    owner.json                    { pid, start_ticks, boot_id, protocol }: the link(2) claim, never removed
    agent.pid                     { pgid, uid } of the agent, for reap
    events.jsonl                  numbered ASCII lines: the source of truth
    report.sock                   the report tools' Unix socket (root:runner 0660)
    control/<id>.json             stop, cancel and steer controls
    driver.err                    the driver's and the agent's stderr
/workspace/<name>                 the checkout, owned by runner
```

### 6.2 Commands

| Command | Behavior |
|---|---|
| `driver start <turn>` | Spawns a detached `run` unless the turn has an owner. One driver per turn, ever: a dead owner is `lost`, never restarted |
| `driver run <turn>` | Claims the turn with `link(2)`, spawns the agent as `runner`, and writes the log |
| `driver follow <turn> --after <seq> --max-ms <ms>` | A pure viewer: prints complete lines after `seq` and exits `finished`, `lost` (owner dead by `/proc` start ticks, never `pgrep -f`), `not_started` or `paused` |
| `driver reap <turn>` | Stops the agent's group, the driver, and any process of the agent user |
| `driver changes <turn> <base sha>` | The bounded candidate tree `openPr` pushes |
| `driver exec-command <id> <workspace> <base64 text>` | The Command box. Runs the text as the agent's uid with `PATH` and `HOME` only, kills it at 120 s, and streams its output. Claims the id first, so a repeated exec runs nothing |
| `lens.mjs` (a third bundle, sent inline in one exec) | Diff and Files for web: `diff`, `tree` and `file`. It reads the work tree against the base revision with a throwaway index and leaves the agent's `.git` byte-identical. Web holds only this `Lens`, never a `SandboxClient`, and every reply is cleaned and scrubbed at the parse ([Phase 3 contract](archive/phase-3-contract.md) §6.1 to §6.4) |

### 6.3 Talking to the agent (ACP)

- Spawn the harness's ACP entrypoint (see the table below) and speak JSON-RPC over its stdio.
- `initialize`, then `session/load` if there is a stored session and the agent supports loading, otherwise `session/new`. The factory-report MCP server is always passed in `mcpServers`.
- Permission requests (`session/request_permission`) are answered by the driver's policy: allow everything inside `/workspace` and `/factory`, and deny anything the playbook forbids. A factory run is a full-autonomy grant (V1 playbook), so no human is asked.
- `session/update` notifications (plan, agent message chunks, tool calls, diffs) are normalized into factory events.

| Harness | ACP entrypoint | Known quirks ([spike 01](archive/spikes/01-desk-research.md#r3-the-four-agents-over-acp)) |
|---|---|---|
| Claude Code | `@agentclientprotocol/claude-agent-acp` | Default mode is `auto`. Under root, `bypassPermissions` exists only with `IS_SANDBOX=1` and `set_mode` errors otherwise, so the driver sets `IS_SANDBOX=1` and switches mode after `session/new`. Cost is USD and cumulative per session, including across `session/load`. A cancelled turn reports 0 tokens in `usage`; the real counts are in `_meta.quota.model_usage`. The agent finds MCP tools via `ToolSearch`, so `report-mcp` tool descriptions must be clear. Runtime egress: the factory's model proxy only (§8), never `api.anthropic.com`. pstack via `_meta.claudeCode.options.plugins` or `~/.claude` in the image |
| Codex | `codex-acp` from `@agentclientprotocol/codex-acp` 2.12.1 ([spike 03](archive/spikes/03-codex.md)) | `INITIAL_AGENT_MODE=agent-full-access`, which also survives `session/load`. Tokens only, no cost. Ignores stdin EOF |
| Cursor | `agent --force --approve-mcps acp` ([spike 04](archive/spikes/04-cursor.md)) | Its ask-question tool arrives as `request_permission` with one allow option per answer, so the driver picks `__ask_question_skip__`. No usage reporting. API key or a browser-link subscription login |
| Grok Build | `grok agent --always-approve stdio` ([spike 05](archive/spikes/05-grok.md)) | Retries an unreachable model host up to 50 times without failing the prompt, so the driver ends the turn after 5 `retry_state` notifications. Never call ACP `authenticate`. Sessions in `~/.grok/sessions` |

The driver speaks ACP protocol v1 and always answers permission requests itself. After `session/load` it ignores `session/update` notifications until the load response resolves (that's the replayed history) and only then sends the new prompt. Measured for Claude: `session/cancel` stops a turn in under 0.1 s and the session accepts the next prompt ([spike 02](archive/spikes/02-live-results.md#s3-r3--r8-claude-code-over-acp-in-an-allow-list-sandbox)).

If a harness lacks `session/load`, the driver starts a new session and prepends `resume_context` (V1 behavior): the previous question, the answer, and a summary of what changed in the branch.

### 6.4 Stopping

The reactor's `deliver_control` step uploads a `stop` control to `control/<id>.json`. The driver sends `session/cancel`, waits up to 30 s (`CANCEL_GRACE_MS` in `packages/driver/src/bin/harness.ts`), then kills the agent process group and logs `driver.finished` with stop `stopped`.

## 7. Live updates

Adopted from Render's template (`app/gateway/hub.ts`, see [port map](archive/v1-port-map.md#borrowed-from-renders-software-factory-template)):

```
driver → events.jsonl → (exec stream) → runTurn → Postgres events (append, versioned)
                                                 → NOTIFY events (in the same tx)
browser ← SSE /api/jobs/<id>/stream ← web: one LISTEN connection per instance → readers read from their own cursor
```

- A notify only wakes readers. Each reader reads from its own cursor, and readers also poll every 5 s, so a missed notify costs latency, never an event.
- Phase 1 has no live delta channel (operator decision, 2026-11-24): the driver coalesces message text into stored parts of about 1 s, so every line is durable. A `live` channel can be added later as an extra, unstored line kind.
- On connect, SSE resumes from `Last-Event-ID`, or from `?after=` when the browser opens a fresh stream. A wake whose read comes back empty reads again at 250, 500 and 1 000 ms, because `readJob` withholds rows while an older transaction is open.
- The stream is behind the owner gate. A signed-out API request gets a 401, not a redirect, because `EventSource` cannot follow one to the sign-in page.
- The notify is `pg_notify('events', <job>)`, sent by `insertEvents` in `packages/db/src/store.ts` for every job whose stream gained a row. Web's one listener is `createHub` in `apps/web/src/live/hub.ts`, shared per process through `hub()` in `apps/web/src/services.ts`. No Key Value or Redis is involved.

## 8. Credentials

| Credential | Stored | Reaches the sandbox? |
|---|---|---|
| GitHub App private key | `github_app.secrets`, encrypted, written by the manifest callback and read by web (installation list) and workflows (tokens) | **No.** `prepare_workspace` clones `main` with a temporary **read-only** single-repo token, minted only when the workspace has no checkout. The token reaches git through `GIT_CONFIG_*` env and a file in a 0700 directory, never a URL, argv or command text, and is revoked after the clone. The step then greps the workspace, the agent's home and the git configs for the token and ends the turn `failed_start` (a `Refused` step) if any trace is left, all before the agent starts. Without a stored App or an installation on the repo, the turn ends `failed_no_github_app` or `failed_github_not_installed` before a sandbox is created. The agent runs as an unprivileged user. Writes happen on the Workflow side (`openPr`) |
| Database URL | env (Blueprint `fromDatabase`) | **No** |
| Anthropic API key | `ANTHROPIC_API_KEY` on the web service only | **No.** The agent gets the proxy's URL and a per-turn token in `input.json`, and the web service adds the key upstream (below) |
| Other provider API keys | `connections`, encrypted | Today, as an env var or credential file for the duration of the job. They move behind the same kind of proxy when their harness lands |
| Subscription logins | `connections`, encrypted credential files | Yes, written to `/factory/creds` and pointed to by the harness's config dir env var |

**Subscription logins** come in two kinds ([spike 01](archive/spikes/01-desk-research.md#r4-subscription-logins-without-stdin)):

- **Device code: Codex and Grok (`connectLogin`).**
  1. A short-lived sandbox runs `codex login --device-auth` or `grok login --device-auth` with an exec held open.
  2. The driver captures the URL and code and emits them as an event, and the dashboard shows them.
  3. When the user approves, the command exits, and the driver uploads `~/.codex/auth.json` or `~/.grok/auth.json`, which is encrypted and stored.

  Codex device auth is beta and must be enabled in the user's ChatGPT security settings. The dashboard says so.
- **Browser link: Cursor.** `agent login` with `NO_OPEN_BROWSER=1` prints a `cursor.com/loginDeepControl` link and polls for about 24 minutes. There is no code to type. The file is `$XDG_CONFIG_HOME/cursor/auth.json` ([spike 04](archive/spikes/04-cursor.md)).

**The model proxy.** The agent never holds the Anthropic key. Each turn's `input.json` carries `llm: { base_url, token }`. The driver sets `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from it, so Claude Code sends `Authorization: Bearer <token>` to `https://<web>/api/llm/...`. The route (`apps/web/src/llm/proxy.ts`) admits the call, forwards it to `api.anthropic.com` with the real key, meters the usage, and records it.

1. **Where it runs: a route in the web service.** The web service is already internet-facing and already holds `DATABASE_URL` and the account-wide `RENDER_API_KEY`, which can read every service's env. A separate service holding only the key would not shrink what a web compromise exposes, and it would add a deploy, a URL and its own database credentials. The cost accepted is that a web deploy cuts streams in flight; the CLI retries connection errors and 5xx. `handleLlm` takes a web `Request` and returns a `Response` with no Next import, so moving it to its own service later is a small entry file. The owner gate's matcher skips `/api/llm/`, because the route authenticates by turn token and the gate must not buffer its bodies.
2. **What passes.** Measured from the pinned `claude-agent-acp` 0.110.1 (Claude Code 2.1.330) against a recording fake upstream with a prefixed base URL: `HEAD <base>/api/hello` (a connectivity probe, no auth) and `POST <base>/v1/messages?beta=true`. The binary also names `/v1/messages/count_tokens`. The proxy answers the probe itself, forwards only those two POSTs, and returns 404 for every other path (files, batches, models, `cache_touch`). It reads the token from `Authorization: Bearer` or `x-api-key`, drops both, and sends the real key as `x-api-key`. It forwards only the request headers the CLI was seen to send (`anthropic-version`, `anthropic-beta`, `content-type`, `accept`, `user-agent`, `x-app`, `x-claude-code-session-id`, `x-stainless-*`), and returns only `content-type`, `request-id`, `retry-after`, `retry-after-ms` and `x-should-retry`. `anthropic-version` must be `2023-06-01`, and each `anthropic-beta` value must be one of the ten measured ones: an unknown beta is a 400, so a CLI bump fails loudly at its first call. `/v1/messages/count_tokens` also accepts `token-counting-2024-11-01`, which the SDK's `countTokens` adds: it opted into the endpoint before it was generally available and changes nothing on a free call. The tenth, `structured-outputs-2025-12-15`, comes with the CLI's title call; it constrains the output to a JSON schema and adds no server tool or fetch. The model must be in the price table (`ALLOWED_LLM_PRICES` in `packages/core/src/llm.ts`), which is the model allow-list: a model the proxy can't price can't be held to a cap.

   **The request boundary** (`readRequest` in `apps/web/src/llm/proxy.ts`, the schema in `apps/web/src/llm/request.ts`) is four steps, and only its output reaches Anthropic:

   1. **Read under a cap.** 30 MiB on `/v1/messages` (Anthropic's own limit is 32 MB; the CLI's largest read, a 20 MiB PDF, is 26.7 MiB as base64) and 8 MiB on `/v1/messages/count_tokens`, which is free to call and which the CLI sends a conversation's text and tools (about 4 MB at a full 1M-token context). A 413 there makes the CLI fall back to its own estimate.
   2. **Scan before parsing.** One pass over the bytes, with no allocation, counts every `{`, `[`, `,` and `:` outside a string as one item and counts nesting by brackets. A body past 400,000 items or 64 levels is a 413 before `JSON.parse`, which builds about 100 bytes of heap per item: a 32 MiB body of `[{},{},…]` took 1.1 GiB of RSS to parse. The pinned CLI's recorded requests hold at most 1,057 items and 11 levels. A tool step with a tiny result adds about 40 items, so even a 1M-token context made only of such steps stays near 330,000 items. The same pass notes any `\uXXXX` escape at or above U+0080, which decides how the body is decoded (below).
   3. **Parse and validate against an allow-list.** The body must be UTF-8 JSON, checked by `isUtf8` over the bytes, which allocates nothing. A body with no escape at or above U+0080 is then decoded byte by byte (latin1), so every string in the parsed tree and its serialized copy takes one byte per character. Decoded as UTF-8, one character above U+00FF (the CLI's system prompt has `—` and `→`) makes them two bytes per character. A body with such an escape, which the CLI's `JSON.stringify` never writes, is decoded as UTF-8 text and charged at that rate (below). The schema runs as zod's `validate`, which stops at the first failure and builds nothing; the 400 names the first top-level field that fails. `safeParse` built 250 MiB of issues for a body of 200,000 bad blocks. Top-level fields are the ten the CLI was recorded to send (`model`, `max_tokens`, `messages`, `system`, `tools`, `metadata`, `thinking`, `context_management`, `output_config`, `stream`), plus `tool_choice`, `stop_sequences`, `temperature`, `top_p`, `top_k`, `speed` and `cache_control`. Each of these is unbilled or billed through the usage the meter prices (`speed: "fast"` at the fast rate, cache writes as reported). `inference_geo` may be absent or `"global"`; `"us"` is billed 1.1x and the CLI does not send it. A workspace can still default to US inference, so the meter prices a call at 1.1x whenever its usage reports an `inference_geo` other than `global`. The reserve stays at the global rate, so a call cut before `message_start` in such a workspace reserves 10 % less than it bills. Any other field (`mcp_servers`, `container`, `service_tier`, `fallbacks`, `thread`, anything new) is a 400. `max_tokens`, the one request number the reserve reads, is required on `/v1/messages` as an integer from 1 to 1,000,000; `0`, `1e400`, `-1`, `1.5`, a string or anything larger is a 400 before admission, which the CLI does not retry the way it retries a 5xx. Each `tools` entry must be a client tool (no `type` or `type: "custom"`, with an `input_schema`), because server tools (web search, web fetch, code execution, MCP toolsets) make Anthropic reach hosts or run code outside the sandbox's egress. Content blocks are an allow-list too: `text`, `image`, `document`, `tool_use`, `tool_result`, `thinking`, `redacted_thinking`, `search_result` (its `source` is a URL string that Anthropic only cites), `tool_reference` inside a tool result, and `tool_addition` or `tool_removal` that name a tool by reference. `context_management` holds only `edits`, each `clear_tool_uses_20250919` or `clear_thinking_20251015`, the two the CLI builds; `compact_20260112` would make Anthropic run a summarizing call. An `image` source must be `base64`, a `document` source `base64`, `text` or `content`, wherever the block sits. Every other block or source (`container_upload` and a `file` source, which read a Files API upload by id, a `url` source, `server_tool_use`, an inline `tool_definition`) is a 400 on both endpoints: Anthropic would fetch an agent-chosen URL or upload outside the egress policy, or process input the reserve never saw. Objects whose keys the schema lists reject any other key, so nothing hides beside an allowed field.
   4. **Serialize the validated object again.** Anthropic gets `JSON.stringify` of the parsed tree the schema accepted, never the original bytes. Duplicate keys, a byte-order mark, invalid UTF-8 or a lone surrogate therefore can't make Anthropic read something the checks did not, and numbers come out as the values that were checked. Keys keep their order. `JSON.stringify` escapes only quotes, backslashes, control characters and lone surrogates, so a body decoded byte by byte, encoded back the same way, gives the bytes the UTF-8 round trip gives; tests compare the two for raw UTF-8 and escaped text. The reserve counts these bytes.

   Measured: the pinned CLI's main-loop call sends 12 client tools (`name`, `description`, `input_schema`, `defer_loading`) and no server tool. Its Read tool sends PDFs and images as `base64` in tool results, and ToolSearch answers with `tool_reference` blocks. WebSearch results (`search_result`) and mid-conversation tool changes come from the CLI bundle, not a recording. The fixtures in `apps/web/src/llm/fixtures/cli-requests.ts` are built from the recorded field sets. The pinned CLI also ran eight tool steps (ToolSearch, Bash, Write, Read of text, a PNG and a PDF) through this proxy against a scripted fake Anthropic: every call was a 200 and settled `complete`.
3. **Streaming.** The response body is a pull stream with a high-water mark of 0, so the proxy reads the next upstream chunk only when the client asks for one. A client that goes away cancels the stream, which aborts the upstream request (the request's own abort signal does too). Limits: 120 s to upstream response headers, 180 s idle between chunks, 60 minutes per call, and the body limits above. Refusals use Anthropic's error JSON: 401 `authentication_error` for a token this factory didn't make, 403 `permission_error` for a turn that ended or passed its deadline, 429 `rate_limit_error` when the turn already holds 10 calls open in this process or a body's memory does not fit right now (below), 413 `request_too_large` for a body past a cap, 400 and 404 for what is not allowed. A token whose turn can't spend is refused before its body is read: the proxy runs the admission checks (state, closed mark, deadline) without the lock first, so an ended turn gets 403 even while it holds every slot, then takes one of the turn's open-call slots, held until the call settles. Every end settles it: the client finishing or going away, a timeout, an upstream failure, also for a client that never reads the response. A body is therefore buffered only for a turn that could spend, and at most 10 at a time per turn.

   **Body memory.** The web service runs Next under Node (`runtime: node`; `next start` has a `node` shebang, which `bun run` honours), on a 512 MB instance where V8's heap limit is 259 MiB (measured in a 512 MB container on Node 22 and 24). The decoded text, the parsed tree and the serialized copy live in that heap; the bytes read, the bytes sent and fetch's copy of them do not. A call holds what its body costs this process, measured from the first byte read to fetch's copy, with the fake Anthropic in another process, on Bun 1.4.5 and Node 22 and 24: at most 6.6 bytes per body byte decoded byte by byte, 10.6 decoded as UTF-8 text, and up to 110 bytes per scanned item. It is charged 8 and 12 bytes per body byte and 160 per item. The bytes are held chunk by chunk as they are read, the rest once the scan has counted the items. The process's budget and a turn's share are both 256 MiB, which fits a body at the 30 MiB cap with up to 100,000 items, or about 21 MiB of escaped text. The call releases its charge, and drops the body, when Anthropic's response headers arrive or the request fails, so a stream that stays open for an hour holds no body memory. A body that alone needs more than the share gets 413, which the CLI does not retry. One that fits but not beside what other calls hold right now gets 429, which the CLI retries, so a turn sending one of the largest bodies makes the others wait for its upload, not fail. So request bodies take at most 256 MiB of charge; at the highest measured ratio of growth to charge (0.88, escaped text) that is about 225 MiB of RSS, of which at most about 60 % is heap (estimated from the stages). The web service measured 135 to 169 MiB of RSS and 81 MiB of heap locally under Node 26, not on Render; assuming at most 200 MiB and 100 MiB there, RSS stays under about 425 MiB of the 488 MiB and the heap under about 235 MiB of 259. `apps/web/src/llm/proxy.test.ts` measures RSS in a separate Bun process and checks that growth stays under the charge for one body at the cap, the largest escaped body, two calls of one turn up to its share, and five turns past the budget, where one or more get 429. Measured: a 32 MiB body with `—`, `→` and an emoji in its system prompt and 2,000 items grew RSS 324 MiB while charged 128 MiB before this accounting; a 30 MiB one now grows it 186 MiB, charged 240 MiB. The 32 MiB `[{},{},…]` body is a 413 before the parse, against 1,116 MiB of RSS before the scan existed. Measured with the pinned CLI against the proxy: it stops a prompt at once on 403, and retries a 401 for minutes (9 attempts in 2 minutes). Upstream errors pass through with their status, so the CLI's own retry logic still applies.
4. **Egress.** Job sandboxes allow the proxy's host (the web service's public URL, §10), `registry.npmjs.org`, `github.com` and `codeload.github.com`; `api.anthropic.com` is gone. The sandbox env is empty. The policy is fixed at create, so a sandbox created before this change keeps the old policy, and the old key in its env, until it is terminated.
5. **The credential: a derived token plus a ledger.** The token is `sft1.<turn id, base64url>.<HMAC-SHA256 of the turn id>`, under a key derived (HKDF) from `FACTORY_ENCRYPTION_KEY`, which web and workflows share. It is unguessable and bound to one turn. It is minted under the current key; during a key rotation the proxy also accepts a token minted under `FACTORY_ENCRYPTION_KEY_PREVIOUS`, so a turn that started before the rotation keeps its model access. Nothing stores it, which is stronger than storing a hash: a database dump holds nothing to replay. Because it is a pure function of the turn, a `start_turn` retry uploads the same `input.json` bytes (turn contract §4.2), which a random token minted per attempt cannot do, and the Workflow side can recompute it for the push scan. Validity is not in the token. The proxy admits a call only while `turns.state = 'running'`, before `turns.deadline + HARD_DEADLINE_GRACE_MS`, and while the turn has no row in `llm_closed_turns` (migration 0011). `end_turn` revokes the token before it sums the cost: `closeLlmAccess` writes that row under the per-turn advisory lock that admission holds from its check to its insert, so every call is either in the ledger before the close commits or sees the close and gets a 403. The row is not a projection, so `db:rebuild` keeps it, and `turn.ended` moving `turns.state` refuses the turn's calls too. Spend lives in `llm_calls` (migration 0010), one row per call. Spend is metered, never enforced (prd §4.2). Admission takes a per-turn advisory lock, checks the turn, and inserts the new row at a worst-case reserve, so the turn's cost counts a call still open at its worst case. The reserve prices the prompt as input written to the 1 h cache plus `max_tokens` of output, at the model's dearest rate, its long-prompt rate where it has one; with server tools refused, no web search is added. The prompt counts the forwarded body at 3 bytes per token, plus 5,000 tokens per `base64` image (the most an image costs after Anthropic's resize, 4,784 on the high-res models) and the whole context window per `base64` document (up to 600 pages of at least an image each can sit in a few hundred bytes), and it stops at the model's context window, which no call's input can pass. So a PDF in the conversation reserves the full window on every call that carries it: about $10.60 on Claude Opus 5.5 with `max_tokens` 128,000, and $26.40 on Claude Fable 5.1. Only the text estimate can fall short. It is an estimate, not a bound: a token is at least one byte, so text denser than 3 bytes per token (digits, CJK, base64-like strings) can hold up to three times as many tokens. It is kept for two reasons. First, it decides a bill only for a call cut before `message_start`, because `message_start` reports the input exactly and a cut call bills the larger of reserve and measured cost; whether Anthropic bills a call cut that early is not known. Second, a bound at 1 byte per token would reserve about three times as much for ordinary code and prose (3 to 4 bytes per token), so every call cut before `message_start`, and every call still open at `end_turn`, would count about three times its likely cost. Such a call can fall short by at most the context window less the estimate, priced as a 1 h cache write; the turn's cost counts a settled call at its full cost, even above its reserve. Settling replaces the reserve with what the call is billed, once, guarded by `settled_at is null`. Anthropic bills a call for everything it generated, also after the client went away, while the proxy sees only the usage reported so far, and a stream reports its output only in the final `message_delta`. So the measured cost (a JSON body's `usage`, or the stream's `message_start` and `message_delta` usage, each field's last value) is billed only when the call ended `complete` and reported its final usage: a `message_delta` with usage, or a whole JSON body. Any other end (the client went away, a timeout, an upstream failure, a stream without its final usage) bills the larger of the reserve and the measured cost, so a call cut early can't free its reserve. An error status from Anthropic bills nothing. The cost is priced at the dearer of the model asked for and the model Anthropic reports in `message_start` or the JSON body, and an answer from a model the price table lacks bills at least the reserve. Prices are integer nano-dollars per token, so sums are exact. After the close, `end_turn` waits up to 15 s for calls still open, then writes the ledger sum as `turn.ended.cost_usd`, the trusted cost; a call still open counts at its reserve. No call can join the ledger after that sum. A call that settles later replaces its reserve in `llm_calls` but not in `turn.ended.cost_usd`. The reserve bounds every call's media and context, so that snapshot falls short only for a call still open after the window whose text ran under 3 bytes per token, and `llm_calls` stays the exact ledger. `agent.usage` stays advisory.

The token is also kept out of what leaves the sandbox. The driver adds `secretValuesOf(input)` (the token) to the values it scrubs from every logged event, and `openPr` refuses a change set or PR text that holds the turn's token (recomputed with `llmTurnToken`) or any string shaped like one (`LLM_TOKEN_PATTERN`), which covers the earlier turns of the attempt whose work is in the same change set.

**Upgrade path:** the Sandbox SDK's `credentials` API (Render Credential Brokering, early access) injects API keys into outbound requests at the network layer, so they never enter the sandbox. It's kept out of the starter template and planned as a setting once it's generally available.

Encryption: AES-256-GCM with `FACTORY_ENCRYPTION_KEY`, which the Blueprint generates (`generateValue: true`) once in the `factory-shared` env group, so web and workflows hold the same key. Each sealed value is bound to its column as associated data (`seal()` in `packages/db/src/sealed.ts`). A sealed value reads `v2.<key id>.<nonce | tag | ciphertext>`. The key id is a hash of the key, so a value names the key that opens it. Values from before key ids (`v1.`, no id) still open with whichever configured key opens them.

**Rotating the key:**

1. Set `FACTORY_ENCRYPTION_KEY_PREVIOUS` in `factory-shared` to the current key, and `FACTORY_ENCRYPTION_KEY` to a new value of at least 32 characters. Both services now seal with the new key and still open values sealed with the old one.
2. Run `bun run db:reseal` with both keys and `DATABASE_URL` set. It re-seals every value not yet under the current key. A second run reports each value as `current`.
3. Remove `FACTORY_ENCRYPTION_KEY_PREVIOUS`.

**Back up the key.** Render keeps the only copy of the generated key. If the env group is deleted or the value is overwritten, the sealed rows cannot be opened again, and the GitHub App must be created anew. Copy the value into a password manager after the first deploy.

**GitHub App storage.** The manifest callback writes the one `github_app` row (migration `0008_github_app`). Its public fields (`app_id`, `slug`, `html_url`, `owner_login`, `client_id`) are plain columns; the client secret, webhook secret and private key are one JSON value sealed with `seal(key, "github_app.secrets", …)`, so a ciphertext copied into another column fails to open. Web unseals it to list installations on the setup page; workflows unseal it per task to mint tokens. The first App saved stays; a second callback finds it instead of overwriting it.

**GitHub tokens** are minted per call by `packages/github`, each for one repo and one grant: `clone` is `contents: read` (handed to `prepare_workspace`, which revokes it after the clone), `push` is `contents: write`, and `pullRequests` is `pull_requests: write`. A token GitHub grants wider than asked is refused. Push and PR tokens exist only in the `openPr` task. The App never asks for `workflows`, and `openOrUpdate` refuses any change set that writes or deletes a path under the repo's `.github` directory (`github_files`) before it calls GitHub. The first path segment is compared after folding case, compatibility forms, combining marks, invisible characters and trailing dots and spaces, so `.GitHub/` or `.gi\u200bthub/` is refused too. That refusal alone does not keep the agent away from the repo's secrets: the factory pushes `factory/**` branches to the target repo itself, so any workflow that already runs on `push` or `pull_request` runs the agent's code with whatever secrets that workflow can read. The target repo must meet the requirements in §9 under "Target repo requirements".

A branch head counts as the factory's own when it is in the attempt's `pr.pushing` or `pr.opened` facts, or when it is the base. `openPr` records `pr.pushing { head_sha }` after it creates a commit and before it moves the branch, so a run that dies after the move still owns the head. A head no fact names (a commit from before `pr.pushing` existed) is adopted only when all of these hold: GitHub reports it verified, its author is the App's bot, its committer is the bot or `GitHub <noreply@github.com>`, the last line of its message is the change set's digest trailer, its only parent is an owned head or the base, and its tree equals the tree the change set builds. Anything else is `head_unknown`.

Agent text is checked before it reaches GitHub. The PR title must be one line, so it cannot write a commit trailer such as `Co-authored-by`. In the title and body, a zero-width space after `@` and inside `fixes`, `closes` or `resolves` before an issue reference keeps a mention from notifying anyone and a merge from closing an issue. The body is framed by a note that the agent wrote it. The caller passes the secrets to scan for, each a literal value or a pattern (today the turn's model token and `LLM_TOKEN_PATTERN`, see the model proxy above); a change set or PR text that contains one is refused as `secret_in_changes`, and the detail names the secret, never its value. The scan matches the text as written, so it catches an accident, not an agent that encodes the value first.

## 9. Security model

- **Trust boundary:** the sandbox is untrusted. It can read its own env and files, and nothing else of ours.
- **Web is the internet-facing holder of the strongest secrets.** It holds `RENDER_API_KEY`, `FACTORY_ENCRYPTION_KEY` and, for the model proxy, `ANTHROPIC_API_KEY`. A Render API key is scoped to the whole account, not to a workspace or a service, so code execution in web reaches every service the account can see. The code cannot narrow that scope. The mitigations are the response headers and dependency upgrades on web, and the operator requirements below.
- **Operator requirements:**
  - Run the factory in its own Render workspace, under an account that owns nothing else of value, so the API key reaches only the factory.
  - Back up `FACTORY_ENCRYPTION_KEY` (see §8).
  - Set a monthly spend limit on the Anthropic API key in the Anthropic Console, so a leaked key or a runaway job has a ceiling.
- **What reaches the sandbox:**
  - a per-turn token for the factory's model proxy, useful only while that turn runs
  - a read-only fetch token
  - the job manifest
- **What leaves the sandbox:**
  - events (via `exec` stdout)
  - the bounded change tree `openPr` collects with `driver changes`
  - nothing else
- **Egress:** an allowlist per sandbox, made of:
  - the factory's model proxy host (never a model provider directly)
  - package registries
  - `github.com` and `codeload.github.com`
  - extra hosts the recipe names

  Policy is re-applied after every restore, never inherited blindly.
- **The agent is contained inside the sandbox.** It runs as `runner` under `prlimit` (4096 tasks, 1 GiB per file, 8192 open files, each cut to the driver's hard limit when that is lower), and the driver ends the turn with a `limit_reached` notice and `stop: "error"` when the agent nears its task limit, sends more than 50 reports, or the log passes 20 000 lines or 32 MiB (`packages/driver/src/bin/limits.ts`). Every secret value in the driver's env, and the turn's model token from `input.json`, is replaced in every event before it is logged, and tool input and output are also redacted by shape. `driver changes` reads the work tree through a root-owned repository with no system, global or repo config and no hooks, so no filter, hook or diff driver the agent configured runs. `base.sh` installs the sandbox's npm packages from a committed lockfile with `npm ci --ignore-scripts` (only Bun's own postinstall runs), and `verify` refuses a snapshot where `runner` can write a directory on root's `PATH` or npm's prefix, or can `sudo`, or where `runner` can't run under those limits. ACP-reported cost is advisory: the agent controls its own ACP stream, so the trusted usage comes from the LLM proxy.
- **Agent requests are checked.** `request_pr` can only push `factory/<KEY>[-aN]` for the job's own repo. The branch name, base and repo come from the job row, never from the agent's payload.
- **Webhooks:** signature verified, dedupe by delivery id (the `delivery:github:<id>` stream).
- **Response headers:** `src/proxy.ts` gives every page a Content-Security-Policy with a per-request script nonce, which Next.js and `next-themes` put on their scripts (`src/security.ts`). Frames, `<base>`, plugins and form posts other than to the app and github.com are refused. `next.config.ts` adds HSTS, `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: same-origin`, and turns off `X-Powered-By`.
- **Spend guard:** the New job form and Resume refuse while `FACTORY_MAX_RUNNING_JOBS` other jobs (default 3) have a turn pending or running. The count is read before the claim, so two submits in the same instant can both pass; it bounds runaway spend, not an exact quota. The proxy meters each turn's model spend (§8) and never caps it.
- **Auth:** one server-side admission check, `admit()`, decides who is signed in and with which role, and every action and route goes through it (V1's `isOwner`, generalized).
- **Who may sign in:** `decideSignIn()` in `core` decides from the GitHub account (numeric id and login), the configured owner login, the owner binding, the account's seat, the invite token the sign-in carries, and the clock. The owner rule runs first and is unchanged: the login in `FACTORY_OWNER_GITHUB_LOGIN` (any case) signs in as owner, and an unset value refuses everyone, members too. Anyone else needs a seat. The OAuth scopes are `read:user` and `user:email`; repo access comes from the GitHub App.
- **A member holds a seat.** The owner invites a GitHub login on `/members`. That appends `member.invited` to the login's `member:<login>` stream with the sha256 of 32 random bytes and an expiry 7 days out; the token is shown once, in the link `/sign-in/invite/<token>`, and never stored. "New link" re-invites, which replaces the token. The landing page's server action starts GitHub sign-in with the token's hash in the OAuth state (`additionalData`), and `validateUserInfo` reads it back with `getOAuthState()`. Better Auth stores that state in `verifications`, so it holds the hash, never the token. A double-submitted invite stores one token, and only the request that stored it shows a link. A join needs an `invited` seat, a GitHub login equal to the seat's login, the token's hash, and a time before the expiry; it appends `member.joined` with the GitHub id at the seat's version, so a join that races a revoke or a second join loses on the version and is decided again. After the join the GitHub id alone admits, with role `member`, and the token is dead. Refusals are `invite_invalid` (no token, a wrong, replaced or revoked token, or another login) and `invite_expired`; an account with no seat and no token stays `not_invited`. The legal seat changes are `decideSeatChange()` in `core/seats.ts`, whose outcome type depends on the change; `inviteMember`, `joinMember` and `removeMember` in `packages/db/src/members.ts` are their only writers, and each locks the seat's `members` row before it appends.
- **Removing a member** appends `member.removed` (also a revoke of an open invite), deletes that member's sessions, and writes the owner's forced hand back (`driver.changed` with `how: "force"`, plus its steer) for every job the member drives, all in one transaction. Their next request is signed out, a new sign-in is refused, and no job is left held by them. A repeat of the removal hands back anything still held. The Members page then only kicks the handed-back jobs. The seat row stays as `removed`, so the login can be invited again on the same stream.
- **The owner is a GitHub id, not a login.** GitHub can hand a released login to an unrelated account. The first allowed sign-in writes `owner_binding`, a one-row table holding that account's GitHub id, the login it was bound under, and when. Later accounts under the same configured login must carry the bound id, or they are refused as `owner_account_mismatch`. Changing `FACTORY_OWNER_GITHUB_LOGIN` alone never moves the binding to another id. It follows an owner rename: the renamed owner is refused until the operator sets the new login, then binds again under the same id. Handing the factory to a different account takes `FACTORY_OWNER_GITHUB_ID` as well, an optional pin; when set, only that id may sign in, and it may replace the binding. A bind that moves the owner to another GitHub id deletes every session and passkey of the previously bound account (`endAccessOf` in `packages/db/src/access.ts`); a first bind or a rename deletes none. A refused account with a different id is logged at error level. The write is a compare-and-set on the row it read, so an account that loses a concurrent bind reads the winner and is decided again.
- **The rule runs at sign-in and on every request.** At sign-in it runs in Better Auth's `user.validateUserInfo`, which gates creating, linking and signing in a user, so a refused account leaves no user and no session. Implicit account linking is off (`accountLinking.disableImplicitLinking`), so a GitHub account whose verified email matches an existing user is refused `account_not_linked` instead of being attached to that user. On every request, `admit()` in `apps/web/src/auth.ts` loads the session and re-runs the rule with the user's stored GitHub id and login. It returns the admitted principal, whose role comes from the sign-in decision, or a refusal. A refusal deletes all of that user's sessions and redirects to `/sign-in/error?error=<reason>`. Better Auth re-validates only OAuth sign-ins, so its `session.create.before` hook runs the same rule through `admitUser()` and refuses to create a session for anyone it does not admit. It throws a 403 whose code is the refusal reason, so the OAuth callback redirects to `/sign-in/error?error=<reason>` and a passkey sign-in answers with that reason. On a first GitHub sign-in the user and account rows are committed before the session is created, so the hook sees the account. Better Auth serves only its GitHub callback and the four passkey ceremony routes over HTTP (`HTTP_AUTH_ROUTES`); every other Better Auth route answers 404, and the server calls sign-in, the session, sign-out and passkey listing and removal through `auth.api`. The factory never calls GitHub as the user, so the account row keeps no OAuth tokens. The Next.js proxy runs this check for every route except `/sign-in`, `/api/auth/*` and `/api/health`, so a new page is gated unless it is made public on purpose. Pages and server actions also call `requirePrincipal()` or `requireCan(action)` from `apps/web/src/principal.ts`, because a server action is covered by the proxy only while its route is. Both share one admission per request through React `cache()`, so a layout and its page run the rule once. `requireCan` answers 404 to a principal whose role lacks the action, so owner-only pages (`/connect`, `/setup/github-app`, `/members`) do not exist for a member. Lint forbids `getSession` outside `auth.ts`, so these guards are the only way to learn who is signed in.
- **Passkeys are a second way in, never a first.** A signed-in person adds a passkey on `/account`; Better Auth's passkey plugin refuses to register one without a session. The relying party id is the hostname of `BETTER_AUTH_URL` (`localhost` in a local run), and the expected origin is that URL's origin, so a passkey works on one deployment's host only. The browser reaches four routes under `/api/auth`: `/passkey/generate-register-options`, `/passkey/verify-registration`, `/passkey/generate-authenticate-options` and `/passkey/verify-authentication`. Listing and removing passkeys are server actions that call `auth.api`. A passkey sign-in creates its session through `session.create.before`, so it obeys the same admission rule as GitHub: a passkey whose user is no longer admitted gets no session, and the sign-in page sends the person to `/sign-in/error?error=<reason>`. Removing a member deletes their passkeys with their sessions, through the same `endAccessOf`. A passkey must verify the user (`userVerification: "required"`, a PIN or biometric, not only a touch) and be discoverable (`residentKey: "required"`); an assertion without the UV flag is refused. Adding a passkey needs a session younger than Better Auth's `freshAge` (one day), so the add form answers `SESSION_NOT_FRESH` with "sign out and sign in again". The two unauthenticated sign-in routes are rate-limited per client IP to 10 requests a minute each, in Better Auth's memory store, which counts per process and so holds only while the dashboard runs as one web instance; every other route keeps Better Auth's default limit.

### Target repo requirements

The factory pushes its branches to the target repo, not to a fork, so the repo's own CI runs on code the agent wrote. Refusing `.github/**` stops the agent from adding or changing a workflow, but an existing workflow still runs the agent's code with the secrets that workflow can read. Before you install the App on a repo, set it up like this:

1. Put deploy and release secrets in [GitHub environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment) with required reviewers, so a job that asks for them waits for a human.
2. Do not give secrets to workflows that run on `push` to `factory/**`. Limit `on: push` to the default branch, or keep secrets out of those jobs.
3. Treat checks that run on `pull_request` from a `factory/**` branch the same as checks on a stranger's PR: no secret beyond a read-only `GITHUB_TOKEN`.

Fork-based PRs, where the factory pushes to a fork and the target repo runs its CI without secrets, were evaluated for Phase 2 and are not adopted. See [the Phase 2 contract](archive/phase-2-contract.md#11-security-carry-ins). Same-repo branches and the requirements above stay.

## 10. Deployment (`render.yaml`)

The repo's [`render.yaml`](../render.yaml) is the source of truth for the Blueprint. It defines:

- `factory-db`, Render Postgres 17 in Oregon.
- `factory-web`, a Node web service. It builds with `bun install --frozen-lockfile && bun run build:web`, runs `bun run db:migrate` before each deploy, and starts with `bun run start:web`.
- `factory-workflows`, the Workflow service. It builds with `bun install --frozen-lockfile && bun run build:driver` and starts with `bun apps/workflows/src/index.ts`.
- `factory-reconcile`, a Cron Job every minute. It builds with `bun install --frozen-lockfile` and runs `bun apps/reconcile/src/index.ts`.
- The `factory-shared` env group, which holds only the generated `FACTORY_ENCRYPTION_KEY`.

A deploy works in one pass. The deployer types each value once in the deploy form, and no service needs a value filled in afterwards. Web prompts for `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `FACTORY_OWNER_GITHUB_LOGIN`, `RENDER_API_KEY` and `ANTHROPIC_API_KEY`. The Anthropic key may stay empty. Only the model proxy reads it, at its first Claude call, so a factory that runs only Codex, Cursor or Grok works without it. The workflows and cron services copy `RENDER_API_KEY` from web with `fromService ... envVarKey`, because an env group cannot hold a prompted value. `FACTORY_MAX_RUNNING_JOBS` is not in the Blueprint. The code defaults it to 3. An operator who wants another limit sets it by hand on both web and workflows. `tests/render-blueprint.test.ts` pins these properties.

Every service pins `BUN_VERSION`. Workflows take no `plan` field (compute is set per task in code), need a `region`, and support only `node` or `python` runtimes. Bun ships inside Render's native runtimes.

Migrations run in web's `preDeployCommand`, and again at the start of every workflow task, under the same advisory lock (`withTurnDeps` and `withPrDeps` in `apps/workflows/src/services.ts`). The two services deploy apart, so a task never runs on a schema older than its own code. Migrations stay additive, so code older than the schema still runs. After migrating, `bun run db:migrate` registers `FACTORY_DEMO_REPO` in `repos` when it is set, and leaves a row that already exists as it is. Only web's `preDeployCommand` has that variable, so the workflow tasks' own migrate registers nothing.

A Blueprint gives the Workflow service a slug with a random suffix (the first deploy got `factory-workflows-6r0b`), so task names are `<slug>/<task>`. The Blueprint hands the slug to the cron as `FACTORY_WORKFLOW_SLUG` (`fromService` with `property: slug`). Web does not take it, because the Workflow service already copies `RENDER_API_KEY` from web, and two services that reference each other have no creation order. Web, the Workflow service, and any other process without that variable look the slug up from the Render API by the service's name (`workflowSlug` in `@factory/sandbox`), never from a hardcoded name.

The Blueprint sets no public URL either, since no Blueprint property gives a web service's public URL. Sign-in takes its base URL from `BETTER_AUTH_URL` when it is set (local dev, a custom domain) and otherwise from `RENDER_EXTERNAL_URL`, which Render sets on every web service. GitHub sends the OAuth callback to `<base URL>/api/auth/callback/github`, so each deploy's GitHub OAuth app names its own URL. Render does not set `RENDER_EXTERNAL_URL` on the Workflow service. Each workflow task that needs the public URL (the model proxy base URL, the job egress allow-list and the GitHub webhook URL) takes `FACTORY_PUBLIC_URL` when it is set. Otherwise it reads `serviceDetails.url` of the web service named `FACTORY_WEB_NAME` (default `factory-web`) from the Render API once per run (`webServiceUrl` in `@factory/sandbox`).

The GitHub App is created with the manifest flow from the owner-only page `/setup/github-app`. The page posts a manifest to `github.com/settings/apps/new`. It asks for contents, pull requests and issues write, and for metadata, checks, statuses and actions read. It subscribes to the `check_run`, `check_suite`, `status`, `pull_request`, `pull_request_review`, `push`, `issues` and `issue_comment` events and points the webhook at `/api/github/webhook` (`REQUIRED_APP_CONFIG` in `packages/github/src/config.ts`). Its `state` carries an expiry and a nonce, with an HMAC over them and the owner's session id under `BETTER_AUTH_SECRET`, so a callback from another session is refused. The nonce is stored in Better Auth's `verifications` table and deleted by the first callback, so each state works once. The callback also refuses an App whose owner is not the signed-in owner (`wrong_owner`). The callback at `/setup/github-app/callback` exchanges the code (`POST /app-manifests/{code}/conversions`) and seals the App's secrets into `github_app`. The code is single-use, so a reload finds the stored App instead of converting again. That way, a viewer never pastes the key by hand, and the key is usable at once, with no env write or redeploy. The page then links to the App's install page and lists where it is installed.

An App made before the factory read issues lacks the issues permission and the two issue events. The setup page lists what is missing. The App owner adds `issues: write` and ticks `issues` and `issue_comment` in the App's settings, because no API changes an App's events. Then each installation's owner approves the new permission on GitHub. Until then the factory files no issue.

## 11. Future: the terminal

Not part of V2. The design keeps the door open:

- The driver is already the one process in the sandbox that can host a PTY (`node-pty` + `tmux`).
- Option A (once Render ships SSH or public URLs): expose the PTY directly.
- Option B (now): the driver dials **out** over `wss://` to the web service, which relays to xterm.js or ghostty-web in the browser. Confirmed live: `wss://` passes the allowlist when the host is listed, and fails when it isn't. Plain `ws://` and unlisted subdomains are blocked.
- "Take over in the real TUI" = `claude --resume <session>` / `codex resume <id>` in that PTY, then **Hand back** returns to ACP.

## 12. Spikes

Every spike is resolved, and every phase that depended on one has merged. The write-ups are in [archive/spikes/](archive/spikes/01-desk-research.md), and the [Phase 4 contract](archive/phase-4-contract.md#what-the-spikes-settled) lists what the spikes settled for Codex, Cursor and Grok. Two API facts from that research still shape the tasks:

- Inside a task, `ctx.run` always waits for its result. To enqueue the next task without waiting, a task calls `render.workflows.startTask(..., { idempotencyKey })` with `RENDER_API_KEY`.
- A sandbox's network policy can't be changed after it is created, so `attach_sandbox` sets it at create.
