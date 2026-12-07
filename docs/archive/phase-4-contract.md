# The Phase 4 contract: four harnesses and a Connect screen

One line: **a harness is a row in a registry, and a credential is a sealed row the owner writes from the Connect screen.** Phase 4 runs Codex, Cursor and Grok as job harnesses next to Claude. Each one is the provider's own agent (`codex-acp`, `agent acp`, `grok agent stdio`), spawned and spoken to over ACP by the driver that already drives Claude. No agent loop is written. The owner signs each provider in on one page, with an API key or the provider's subscription login, and a job picks its harness and model when it is filed.

Grounded in `main` at `d88be0a` (after #60), read in the code:

- `packages/driver/src/bin/{claude,core,shell,main,secrets}.ts`, `packages/driver/src/protocol.ts`, `packages/events/src/{agent,factory}.ts`
- `packages/sandbox/provision/base.sh`, `packages/sandbox/src/base-snapshot.ts`, `packages/core/src/{llm,sweep,evidence,dispatch}.ts`
- `packages/db/src/{schema,sealed,github-app,jobs,projections,llm,cli}.ts`, `packages/db/src/journal.test.ts`
- `apps/workflows/src/{index,services}.ts`, `apps/workflows/src/turn/{run-turn,ensure-sandbox}.ts`, `apps/workflows/src/job/perform.ts`, `apps/workflows/src/ops/follow-up.ts`
- `apps/web/src/app/setup/github-app/{page,actions}.tsx`, `apps/web/src/app/(dashboard)/new-job-form.tsx`, `apps/web/src/jobs/{actions,start-job}.ts`, `apps/web/src/llm/proxy.ts`
- the spikes run for this phase on 2026-11-30: [03 Codex](spikes/03-codex.md), [04 Cursor](spikes/04-cursor.md), [05 Grok](spikes/05-grok.md)

Each claim is marked **PROVEN** (read in the code at `d88be0a`, or measured in a spike) or **ASSUMED**. The checks that need a provider credential could not run in the spikes, because credentials reach the factory only through the Connect screen this phase builds. They run as the live checks of P4-3 and P4-5.

---

## Problem

The driver can run only Claude. The seam exists but is closed:

- `HarnessProfile` has `harness: "claude"` as a literal type, and `CLAUDE` is its only value (`packages/driver/src/bin/claude.ts:1`). `main.ts` spreads `CLAUDE` with no input to choose another. **PROVEN.**
- `agentEnv` always sets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_MODEL` (`packages/driver/src/bin/shell.ts:180`). **PROVEN.**
- `TurnInput` has no harness field and requires `llm` with a turn token (`packages/driver/src/protocol.ts:59`). `session.ready.harness` is `z.literal("claude")` (`packages/events/src/agent.ts:35`). **PROVEN.**
- The base image installs only `claude-agent-acp` (`packages/sandbox/provision/base.sh`), and `ToolVersions` is a strict object of those fields (`packages/sandbox/src/base-snapshot.ts:33`). **PROVEN.**
- Job sandboxes allow the proxy host, `registry.npmjs.org`, `github.com` and `codeload.github.com` (`jobEgress`, `apps/workflows/src/services.ts:23`). No provider host is listed. **PROVEN.**

Nothing stores a provider credential:

- The only sealed column is `github_app.secrets`. There is no `connections` table, and `db:reseal` knows only `github_app` (`packages/db/src/cli.ts:31`). **PROVEN.**
- Architecture §8 describes `connections` and a device-code `connectLogin`, but neither is built. **PROVEN.**

Nothing records a job's harness or model:

- `jobs` has neither column (`packages/db/src/schema.ts:36`). The model lives on the turn (`turns.model`). The dashboard never sends one, and reactor turns ask for `model: null` (`apps/workflows/src/job/perform.ts:29`). Only a follow-up copies the previous turn's model (`apps/workflows/src/ops/follow-up.ts:27`). **PROVEN.** A job-wide choice therefore needs a job-wide carrier.

## What the spikes settled

All three agents run headless over ACP protocol 1 in a Render sandbox, as root and as `runner`, with no stdin or PTY. Each fails `session/new` with `-32000 Authentication required` when it has no credential, before any MCP server starts. Each has a subscription login that runs without stdin. **PROVEN** (spikes 03 to 05).

| | Codex | Cursor | Grok |
|---|---|---|---|
| Package | `@agentclientprotocol/codex-acp` 2.12.1 (npm, bundles `codex` 0.172.0) | tarball `downloads.cursor.com/lab/2026.11.22-e9042b2/linux/x64/agent-cli-package.tar.gz` | `@xai-official/grok` + `@xai-official/grok-linux-x64` 1.0.92 (npm, brotli binary) |
| Image size | +447 MB | +539 MB | +208 MB |
| Launch | `codex-acp` | `agent --force --approve-mcps acp` | `grok agent --always-approve stdio` |
| Fixed env | `CODEX_HOME=<creds>/codex`, `NO_BROWSER=1`, `INITIAL_AGENT_MODE=agent-full-access` | `NO_OPEN_BROWSER=1`, `AGENT_CLI_CREDENTIAL_STORE=file`, `XDG_CONFIG_HOME=<creds>/cursor` | `GROK_DISABLE_AUTOUPDATER=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` |
| API key | `CODEX_API_KEY`, plus `DEFAULT_AUTH_REQUEST={"methodId":"api-key"}` | `CURSOR_API_KEY` | `XAI_API_KEY` |
| Subscription login | `codex login --device-auth`: URL and code at 0.4 s, expires after 15 min. Needs device login enabled in ChatGPT security settings | `agent login`: a `cursor.com/loginDeepControl?…` link at once, polls about 24 min, no code | `grok login --device-auth`: URL and code at 0.56 s; the process quit after about 25 min (the code is valid 30) |
| Login file | `$CODEX_HOME/auth.json` | `$XDG_CONFIG_HOME/cursor/auth.json` | `GROK_AUTH_PATH` (keep `GROK_HOME` at the runner's home for `sessions/`) |
| Login sandbox egress | `auth.openai.com` | `api2.cursor.sh` | `auth.x.ai` |
| Job egress, API key | `api.openai.com`, `chatgpt.com` | `api2.cursor.sh` | `api.x.ai` |
| Job egress, subscription | `chatgpt.com`, `auth.openai.com` | `api2.cursor.sh` | `cli-chat-proxy.grok.com`, `auth.x.ai` (ASSUMED) |
| Model | config option `model` (11 listed, default `gpt-6.2-sol`) | config option `model` or `--model` (list needs a credential) | config option `model` (`grok-4.6`, `grok-4.5` built in) |
| Usage | tokens only | none | tokens, USD on API-key traffic only (ASSUMED) |
| `session/load` | yes, 0.65 s; mode not restored, `INITIAL_AGENT_MODE` covers it | `loadSession: true` (replay needs a credential) | yes; replay marked `_meta.isReplay` |

Differences from Claude that need driver code. **PROVEN** in the spikes unless marked.

1. A Cursor "ask question" tool arrives as `session/request_permission` with one `allow_once` option per answer. Taking the first allow option would answer the question. The driver picks `__ask_question_skip__` when it is offered.
2. Grok never fails a prompt when its model host is unreachable. It retries up to 50 times and reports only `_x.ai/session_notification` with `retry_state`. The driver ends the turn `failed` after 5 such retries.
3. Grok and Codex send notifications other than `session/update`. The normalizer ignores unknown methods.
4. Codex ignores stdin EOF. The driver's group kill at turn end already covers it.
5. Grok's ACP `authenticate` blocked 45 s. The driver never calls `authenticate` for any harness.
6. A missing, rejected or expired credential is `-32000` on `session/new` or `session/prompt`. Cursor answers a bad key with `-32603` and `data.message: "Failed to initialize session services"` instead. The driver ends the turn `failed_start` with the reason `credential_rejected`, and the job page says to reconnect the provider.

## Shape

### 1. The harness registry (`packages/core/src/harness.ts`)

```ts
export const HARNESS_IDS = ["claude", "codex", "cursor", "grok"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export type ConnectionMethod = "api_key" | "subscription";

export type HarnessSpec = {
  id: HarnessId;
  label: string;                       // "Claude Code", "Codex", "Cursor", "Grok Build"
  methods: readonly ConnectionMethod[]; // [] for claude: it uses the server key through the proxy
  models: readonly { id: string; label: string }[];
  egress: Record<ConnectionMethod | "proxy", readonly string[]>;
  loginEgress: readonly string[];
};
export const HARNESSES: Record<HarnessId, HarnessSpec>;
```

`core` keeps its rule: no imports, no side effects. The driver's launch profiles stay in the driver (`packages/driver/src/bin/harness.ts`, renamed from `claude.ts`), one `HarnessProfile` per `HarnessId`, so `core` holds what web and workflows read and the driver holds what only the sandbox needs. A test asserts both registries have the same keys.

A model id of `null` means the harness's own default. The pickers list `models`, and nothing else is accepted (`createJob` refuses an unknown pair). The lists start from the spikes' built-in catalogs and are corrected from the first credentialed turn in P4-5.

### 2. Connections (`packages/db/src/connections.ts`, migration 0029)

```sql
create table connections (
  provider    text primary key check (provider in ('codex','cursor','grok')),
  method      text not null check (method in ('api_key','subscription')),
  secret      text not null,          -- seal(keys, 'connections.secret:<provider>', json)
  hint        text not null,          -- "key ending 4f2a" or "signed in 2026-11-30"; never secret material
  updated_at  timestamptz not null default now(),
  updated_by  text not null           -- the actor, as P3-4 writes it
);
create table connection_logins (
  id          uuid primary key,
  provider    text not null,
  state       text not null check (state in ('starting','waiting','approved','failed','expired','cancelled')),
  url         text, user_code text, expires_at timestamptz,
  error       text, sandbox_id text,
  created_at  timestamptz not null default now(), updated_at timestamptz not null default now()
);
```

- One connection per provider. Saving one method replaces the other, because Grok prefers a stored login over a key and Codex reads both (spikes 03, 05). The sealed JSON is `{ api_key }` or `{ auth_file }` (the file's text).
- The purpose string binds a ciphertext to its provider, so a Codex secret copied into the Grok row does not open.
- `db:reseal` re-seals `connections.secret` too.
- Web reads only `provider`, `method`, `hint` and `updated_at`. Only workflows unseal.

### 3. The Connect screen (`/connect`)

An owner-gated page with four cards, linked from the site header. Each card shows the provider, its state (`Not connected`, `API key · key ending 4f2a`, `Subscription · signed in <date>`, or `Server key` for Claude), and the actions its `methods` allow.

- **API key.** A password input and Save. The server action trims the key and checks its length and its provider's prefix (`sk-` for Codex, `xai-` for Grok; Cursor's key shape is not documented, so it has none). It then seals and writes. The key never returns to the browser.
- **Subscription.** "Sign in with ChatGPT" / "Sign in with Cursor" / "Sign in with Grok" starts `connectLogin`. The card polls the login row every 2 s and shows the link, the user code when the provider has one, and a countdown to `expires_at`. Codex also shows that device login must be enabled in ChatGPT's security settings. Cancel ends it.
- **Disconnect.** Deletes the row after a confirm dialog.
- **Claude.** No action. It says the factory's server key reaches Claude through the model proxy. A pasted `claude setup-token` would bypass the proxy and its spend cap, so it is not offered in this phase.

### 4. `connectLogin` (a Workflow task)

1. Create a sandbox from the current base snapshot, named `login_<provider>_<login id>`, with the provider's `loginEgress` only.
2. Hold one `execStream` of the provider's login command as `runner`, with the creds dir set as in the table. Strip ANSI, match the URL (and code) with a per-provider pattern, write `waiting` with `url`, `user_code` and `expires_at`.
3. On exit 0, read the login file, seal it, upsert `connections` (method `subscription`), write `approved`. On a non-zero exit or the deadline, write `expired` or `failed` with the last stderr line, scrubbed.
4. Always terminate the sandbox. Cancel writes a `cancelled` request the task polls between reads.

`TASK_TIMEOUT_SECONDS.connectLogin` is 35 minutes and `RETRY.connectLogin` is none: a dead login is started again by the owner, never resumed. The sweep learns the `login_` prefix and removes any such sandbox older than 40 minutes (`packages/core/src/sweep.ts`).

### 5. Credentials into a turn, and back

- `TurnInput` gains `harness: HarnessId` and an `auth` union that replaces `llm`:
  `{ kind: "proxy", base_url, token }` (Claude), `{ kind: "api_key", value }`, or `{ kind: "file", text }`.
- `prepare_workspace` is unchanged. `start_turn` unseals the job's connection and puts it in `input.json`. A job whose harness has no connection ends `failed_start` with `not_connected` before a sandbox is created, like `failed_no_github_app`.
- The driver writes a `file` credential to the profile's path under `/factory/creds/<harness>/`, owned by `runner`, mode 0600, before it spawns the agent, and sets the profile's key variable for `api_key`.
- `secretValuesOf(input)` adds the key, or every string of 20 characters or more in the login file. `prSecrets` in workflows adds the same values, so `openPr` refuses a change set that holds one. `SECRET_ENV` adds `CODEX_API_KEY`, `OPENAI_API_KEY`, `CURSOR_API_KEY` and `XAI_API_KEY`.
- **Write-back.** Codex, Cursor and Grok refresh their login files. `end_turn` downloads the file. If its text differs from what the turn started with, it re-seals it into `connections` only when the row's `updated_at` is still the one the turn read, so a newer sign-in is never overwritten. **ASSUMED:** two concurrent jobs on one subscription may race a refresh-token rotation. P4-5's live check runs two at once.

### 6. The job's harness and model (migration 0030)

- `job.claimed` gains `harness` (default `claude`) and `model` (nullable). The `jobs` projection writes `jobs.harness` and `jobs.model`, both `JOB_WIDE`.
- Every turn reads the job's harness. A turn's `model` is its own request when not null, else the job's model. A reactor turn therefore keeps the job's model.
- The new-job form gains a harness select, which lists every harness and marks the ones not connected, and a model select filled from `HARNESSES[h].models` with "Default" first.
- The job sandbox's egress is `jobEgress` plus `HARNESSES[h].egress[method]`, fixed at create. A retry with a changed connection method gets a new sandbox anyway.

### 7. Cost

Claude keeps the ledger and the spend cap. For the others the factory has no ledger. `turns.cost_usd` is the turn's own share of the agent's reported session cost when the agent reports one (Grok on an API key): the session total at the turn's end less the total at the previous turn of the same session, never below 0. It is null when the agent reports no cost. A resumed session reports a running total, so storing the raw total would count earlier turns again. The board and job page show "cost unknown" for a null, and show tokens when the agent reports them. **The per-turn spend cap does not apply to Codex, Cursor or Grok.** The operator sets a limit at the provider instead, as §9 already asks for Anthropic. Routing Codex through its `gateway` auth method and Grok through `--xai-api-base-url` would put them behind the proxy; that is follow-up work, not Phase 4 (Alternatives).

## Invariants

1. A provider credential is in plaintext only in a workflow task's memory, in `input.json` and the creds dir of a sandbox running a job of that harness, and in a login sandbox. Web never unseals it.
2. A login sandbox lists only its provider's login hosts and lives at most 40 minutes.
3. A job's harness and model never change after `job.claimed`.
4. The driver answers every `session/request_permission` itself and never calls `authenticate`.
5. No log line, event, PR body or change set carries a credential value (`secretValuesOf`, `prSecrets`).
6. Migrations 0029 and 0030 are additive, and the journal's `when` increases up the stack.

## Units and PRs

One linear stack: P4-1 targets `main`, and each later PR targets the one before it. Each PR has an owner subagent (Opus) and a fresh auditor (Opus) at its exact head, and CI must pass. Unit tests fail without the change. The lead runs the live checks on Render (`srv-dc2n8te8bjmc738783tg`, `wfl-dc2n8te8bjmc738784bg`) and the UI checks on `localhost:3000` with screenshots. **Review-gated** PRs (P4-1, P4-3, P4-5) land after the operator sees their screenshots. The next migration is 0029.

**P4-0: this document and the spikes.**
- Files: `docs/phase-4-contract.md`, `docs/spikes/03-codex.md`, `docs/spikes/04-cursor.md`, `docs/spikes/05-grok.md`, `docs/architecture.md` (§6.3 table, §8 subscription logins with Cursor's browser login, §12 rows R3, R4 and R8).
- No code. Check: `bun test tests/docs-links.test.ts`.

**P4-1: connections and the Connect screen with API keys.** Review-gated.
- Files: `packages/core/src/harness.ts` (registry, no driver profiles yet), `packages/db/src/{schema,connections,cli}.ts`, `packages/db/drizzle/0029_connections.sql` with snapshot and journal, `apps/web/src/app/connect/{page,actions}.tsx`, `apps/web/src/components/connect/*`, `apps/web/src/components/ui/{input,dialog}.tsx` (shadcn), `components/site-header.tsx`.
- Build: §2 and §3 without the Sign-in buttons (they render disabled with "available in the next update").
- You see: `/connect` with four cards. Saving a Codex key turns the card to "API key · key ending xxxx". Reloading keeps it. Disconnect empties it.
- Unit: `connections.test.ts` "a saved key is sealed under connections.secret:<provider>, and the Grok purpose cannot open a Codex ciphertext" (fails without the purpose), "saving a subscription replaces the API key", "listConnections returns no secret field". `actions.test.ts` "saveApiKey refuses a non-owner, an empty key and a 4 KB key". `cli` "db:reseal re-seals a connection under the new key". `journal.test.ts` passes with 0029. `lint-boundary.test.ts` passes (every action starts with `requireOwner`).
- Live: deploy the branch to Render. The migration applies (logs). The page loads behind the owner gate. A planted key `sk-test-p4-…` is not in the HTML or any response (`curl` with the owner cookie, grep). Screenshots on `localhost:3000`, light and dark, 1280 and 390 px.
- Perf: `/connect` server render under 300 ms locally (the median of 10 `curl` runs), with four rows.

**P4-2: the base image carries the three agents.**
- Files: `packages/sandbox/provision/base.sh` (pins, lockfile, Cursor tarball with sha256, Grok decompression with sha256, links, `verify` fields), `packages/sandbox/src/base-snapshot.ts` (`ToolVersions`, `BUILDER_EGRESS` adds `downloads.cursor.com`), `packages/sandbox/src/base.test.ts` (a pinned tarball with a hash is allowed beside npm packages).
- Build: install as the spikes did. Remove `/root/.codex` and any Grok or Cursor state before the snapshot.
- You see: `buildBaseSnapshot` on Render writes a snapshot whose `verify` line names `codexAcp 2.12.1`, `cursorAgent 2026.11.22-e9042b2`, `grok 1.0.92`.
- Unit: `base.test.ts` "the lock pins codex-acp and grok at the script's versions", "the Cursor tarball and the Grok binary are checked by sha256" (fails with a wrong hash), "`ToolVersions` refuses a verify line without codexAcp".
- Live: run `buildBaseSnapshot` on the branch. Then restore it into an `fx-`-free test sandbox (`spike-p4-…`), run `codex-acp`, `agent acp` and `grok agent stdio` through an ACP `initialize` as `runner`: each answers protocol 1. Check that main's code builds its own base when Render returns to `main` (the provision hash differs).
- Perf: build time and snapshot size, and restore to first exec (n=5) against R2's 1.4 s median. Fail if the median passes 3 s.

**P4-3: subscription logins.** Review-gated.
- Files: `apps/workflows/src/connect/login.ts`, `apps/workflows/src/{index,services}.ts`, `packages/core/src/{dispatch,sweep,connect-login}.ts` (patterns, the login state machine, the `login_` prefix), `packages/db/src/connections.ts` (login rows), `apps/web/src/app/connect/*` (Sign-in, poll, Cancel).
- Build: §4.
- You see: pressing "Sign in with Grok" shows a link and a code within 10 s. Approving it in a browser turns the card to "Subscription · signed in <date>".
- Unit: `connect-login.test.ts` "each provider's recorded stdout yields its URL and code" (fixtures from spikes 03 to 05, ANSI included), "a line without a match stays starting", "exit 0 after waiting is approved, a deadline is expired". `sweep.test.ts` "a login_ sandbox is kept for 40 minutes and swept after". `login.test.ts` (fake sandbox) "the sandbox is terminated on approve, fail, cancel and a thrown error".
- Live: on Render, start each login. Each shows its link (and code) on the card. **The operator approves the ones he wants** (the only step only he can do). An approved login lands as a sealed row (`hint` only on the page). A cancelled login's sandbox is gone within 30 s. Screenshots of each card's waiting and signed-in states.
- Perf: start press to link shown, n=3 per provider. Fail above 15 s.

**P4-4: the driver drives four harnesses.**
- Files: `packages/driver/src/bin/{harness,core,shell,main,secrets}.ts` (`claude.ts` renamed), `packages/driver/src/protocol.ts` (`harness`, `auth`), `packages/events/src/agent.ts` (the harness enum, usage fields), `packages/testing/src/fake-acp.ts` and recorded fixtures for Codex, Cursor and Grok `initialize` and `session/new`.
- Build: §5's driver half. The model is set with `session/set_config_option { configId: "model" }` when the agent advertises that option, else Claude's env. The six differences in "What the spikes settled".
- You see: nothing in the UI. A Claude turn behaves byte for byte as before.
- Unit: `core.test.ts` "a Cursor ask-question permission is answered with __ask_question_skip__" (fails today), "five Grok retry_state notifications end the turn failed", "an unknown notification method is ignored", "-32000 on session/new, and Cursor's -32603 with the message Failed to initialize session services, end failed_start credential_rejected", "the model goes through set_config_option when offered". `shell.test.ts` "a codex api_key turn sets CODEX_API_KEY and no ANTHROPIC_ variable", "a file credential is written 0600 as runner before spawn". `secrets.test.ts` "every string of 20+ characters in a login file is scrubbed from events". The existing Claude fixture tests pass unchanged.
- Live: in a test sandbox from P4-2's snapshot, run `driver run` per harness with a fake credential: the log reaches `session.ready` with the right `harness` and then `failed_start credential_rejected`.
- Perf: `driver run` to `session.ready` per harness, n=3. Fail above 20 s (Codex stalls 9 to 15 s without `chatgpt.com`, so its egress must be right).

**P4-5: jobs pick a harness and a model.** Review-gated.
- Files: `packages/events/src/factory.ts` (`job.claimed.harness`, `.model`), `packages/db/src/{schema,projections,jobs}.ts`, `packages/db/drizzle/0030_jobs_harness.sql`, `apps/workflows/src/turn/{run-turn,ensure-sandbox}.ts` (input auth, egress, write-back, `not_connected`), `apps/workflows/src/services.ts` (`prSecrets`), `apps/web/src/jobs/{actions,start-job}.ts`, `apps/web/src/app/(dashboard)/new-job-form.tsx`, the job page's header (harness and model), the cost cell ("unknown").
- Build: §5's workflow half, §6, §7.
- You see: the new-job form with a harness and model select. A Codex job runs, its page says "Codex · gpt-…", and it opens a PR.
- Unit: `projections.test.ts` "job.claimed with harness and model writes jobs.harness and jobs.model, and an old job.claimed without them reads claude and null" (fails today), "every jobs column is in ATTEMPT_RESET or JOB_WIDE". `run-turn.test.ts` "a reactor turn uses the job's model", "a harness with no connection ends not_connected with no sandbox", "write-back re-seals a changed login file and skips it when the row changed meanwhile", "the job sandbox lists the harness's hosts". `actions.test.ts` "createJob refuses a model the harness does not list".
- Live: on Render, against `ski043/marshal-factory-demo`, one real job per harness (Claude, Codex, Cursor, Grok) with a small task. Each turn reaches the agent, calls `report_stage`, ends, and opens a PR. Record per harness: `session/load` on a follow-up, `session/cancel` time on a steer, usage reported, the hosts a real turn needs (a denied host shows as a stall or retry in the log), and the login file write-back for a subscription. Two Codex subscription jobs at once for the refresh race. Screenshots of the form and a job page on `localhost:3000`.
- Perf: turn start (`start_turn` to `session.ready`) per harness against Claude's on the same day, n=3. Fail when a harness's median is more than 15 s slower than Claude's.

## Alternatives considered

- **Proxy every provider now.** Codex's `gateway` auth method sends model calls to any base URL with a bearer token (spike 03), and Grok takes `--xai-api-base-url` (spike 05). Both would keep an API key out of the sandbox and restore the spend cap. Each needs its own request schema, allow-list, meter and price table, as the Anthropic proxy did (architecture §8). A subscription login cannot use it, and Cursor speaks Connect-RPC to its own backend. Rejected for Phase 4 because it more than doubles the phase. Architecture §8 already accepts provider keys in the sandbox "until their harness lands". Codex's gateway is the cheapest first follow-up.
- **A custom agent loop over each provider's API.** Ruled out by the goal: each provider's own agent, behind ACP.
- **Connect validates a key by running `session/new` in a sandbox.** It costs a sandbox per save and still says nothing about the model call. The first job's `credential_rejected` names the problem as well. Not built.
- **Per-turn harness choice.** A turn on another harness cannot load the session, and the egress is fixed per sandbox. The choice is per job.

## Risks

- **Two jobs on one subscription race a refresh.** P4-5 tests it. If the second job's token dies, the fallback is one running job per subscription connection.
- **The base snapshot grows by about 1.2 GB.** P4-2 measures restore time and fails above a 3 s median.
- **Runtime hosts after the first model call are unmeasured.** P4-5's live turns find them. A missing host shows as Codex's 9 to 15 s stall or Grok's retries, which the driver turns into a failed turn, never a hang.
- **Usage and cost.** Codex and Cursor turns cost "unknown" in the factory. The provider's own limit is the only cap.
- **Codex device login is off by default** in ChatGPT's security settings. The card says so.

## Operator decisions

- Credentials reach the provider through the Connect screen, never through the lead (2026-11-30).
- Defaults taken under the lead's grant, which the operator can reverse: Claude's card has no login action in Phase 4, and non-Claude turns run without a spend cap (§7).

## Implementation reconciliation

Filled per PR as it closes.
