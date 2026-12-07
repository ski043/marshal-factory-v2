# Spike 04: Cursor CLI over ACP, without a credential (R3, R4, R8)

Date: 2026-11-30, 17:00 to about 17:35 UTC. Account: the factory's Render workspace, default sandbox group, base image (Debian 12, Node 24.22.1, 1 CPU, 2 GB). SDK `@renderinc/sdk` 1.10.0. Cursor CLI build `2026.11.22-e9042b2` (`agent --version`). Client host: a laptop in Europe.

The operator gave no Cursor credential, so no model call ran. Everything that works without one was measured. Each check that needs one records what happens without it and is marked **NEEDS CREDENTIAL**.

The instruments were throwaway scripts in a local scratch directory, not in the repo:

- `sbx.mjs` creates, execs in, uploads to and terminates sandboxes. Render keys came from the operator's `.env` into process env only.
- `acp-probe.mjs` is a raw ACP v1 client over newline-delimited JSON-RPC, the same framing as `packages/driver/src/bin/acp.ts`. It advertises no `fs` and no `terminal` (like the driver), answers `session/request_permission` with the first `allow_*` option, and logs every frame with a timestamp.
- `mcp.mjs` is a stdio MCP server with one tool, `report_stage(stage, summary)`, as in S3.
- `hostlog.cjs` is loaded with `NODE_OPTIONS=--require`. It logs every `dns.lookup`, `net.Socket.connect` and `tls.connect` of the Cursor Node process. It sees the main process only, so the allow-list runs below are the authority on egress.

Sandboxes, all named `spike-p4-cursor-<n>`:

| n | Id | Policy | Used for |
|---|---|---|---|
| 1 | `sbx-18p4gdc6qn7vf3r2c73cogd5g` | allow-all | official installer, bundle inspection, ACP as root, `agent login` held 75 s and to give-up |
| 2 | `sbx-18p4gdc6qqjou01pc739n2cp0` | allow-list `downloads.cursor.com`, `api2.cursor.sh` | system-wide install, everything as root and as `runner` |
| 3 | `sbx-18p4gdc6qqjutlv9c73fvmdbg` | allow-list `downloads.cursor.com` | the same matrix with `api2.cursor.sh` blocked |

Bogus credentials (`CURSOR_API_KEY=key_0000spikebogus`, `CURSOR_AUTH_TOKEN=spikebogus`) were used to see how a bad credential fails. They are not real keys.

| Q | Question | Verdict |
|---|---|---|
| 1 | Install | **CONFIRMED.** One pinned tarball from `downloads.cursor.com`, 4.0 s, 539 MB, installs system-wide and runs as `runner` |
| 2 | `initialize` | **CONFIRMED.** Protocol 1, `loadSession: true`, MCP http+sse, one auth method `cursor_login` |
| 3 | `session/new` without credentials | **CONFIRMED that it fails:** `-32000 Authentication required` before any MCP server starts. Modes, models and permission prompts: **NEEDS CREDENTIAL** |
| 4 | Auth without stdin | **CONFIRMED** (mechanism): `CURSOR_API_KEY`, `--api-key`, `CURSOR_AUTH_TOKEN`, or `~/.config/cursor/auth.json`. A real key working: **NEEDS CREDENTIAL** |
| 5 | Model selection | **CONFIRMED** (mechanism): `--model`, ACP config option `model`, `cursor/list_available_models`. The list itself: **NEEDS CREDENTIAL** |
| 6 | Usage reporting | **CONFIRMED absent** (from the bundle): `session/prompt` returns only `stopReason`. Live check: **NEEDS CREDENTIAL** |
| 7 | `agent login` without stdin or PTY | **CONFIRMED headless.** It prints a login URL on stdout and polls about 24 minutes. Completion: **NEEDS CREDENTIAL** (a human approving) |
| 8 | Egress | **CONFIRMED for install, initialize, session/new and login:** `api2.cursor.sh` only at runtime, `downloads.cursor.com` at build. Hosts of a model turn: **NEEDS CREDENTIAL** |

The answer to "can Cursor run headless at all" is yes. Nothing observed blocks driving it like Claude over ACP. The desk research was wrong on one point: Cursor has a headless subscription login.

---

## Q1 (R3): Install

**What ran.** `curl https://cursor.com/install -fsS | bash` as root in sandbox 1. Then, in sandboxes 2 and 3, the tarball the script downloads, extracted to `/opt` (`install-cursor.sh`, the shape a `base.sh` step would take).

The installer is 6.3 KB of bash. It downloads one tarball for a pinned build and links it into the user's home:

```
DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.11.22-e9042b2/${OS}/${ARCH}/agent-cli-package.tar.gz"
FINAL_DIR="$HOME/.local/share/cursor-agent/versions/2026.11.22-e9042b2"
ln -s .../cursor-agent ~/.local/bin/agent
ln -s .../cursor-agent ~/.local/bin/cursor-agent
```

`agent` and `cursor-agent` are the same file. It's a bash wrapper that runs the bundled Node (`node`, v24.22.1, 122 MB) on `index.js` with `--disable-sigusr1 --use-system-ca`. The bundle also holds `rg`, native addons (`file_service`, `merkle-tree-napi`, `pty.node`, sqlite3, tree-sitter), and two single-executable builds (`cursor-agent-sea` 129 MB, `cursor-agent-worker-sea` 143 MB). It uses neither the system Node nor npm.

System-wide install as root, then run as `runner` (sandbox 2):

```
download+extract secs: 4.01
539M	/opt/cursor-agent/2026.11.22-e9042b2
2026.11.22-e9042b2                       # agent --version as root
2026.11.22-e9042b2                       # runuser -u runner -- agent --version
```

Sandbox 3 gave the same 4.01 s and the same output. The official script took 4.58 s in sandbox 1. `agent --version` needs no network: it ran in sandbox 3, where `api2.cursor.sh` is blocked. The wrapper resolves its own directory with `realpath`, so a symlink from `/usr/local/bin` works, and the tree only needs to be world-readable (`chmod -R a+rX`). Per-user state goes to `$HOME/.cursor` (`cli-config.json`, `statsig-cache.json`, `projects/`), `$HOME/.config/cursor` (credentials) and `$HOME/.cache/cursor-compile-cache`.

**Builder hosts:** `downloads.cursor.com` only, when the build pins the tarball URL instead of piping `cursor.com/install`. Sandbox 3 had nothing else and the install succeeded.

**Answer: CONFIRMED.** Install takes about 4 s and adds 539 MB uncompressed to the base snapshot (the current base is 381 MB). The CLI has no version pin of its own beyond the URL path, so `base.sh` pins `2026.11.22-e9042b2` in the URL and checks `agent --version` in `verify`.

## Q2 (R3): `initialize`

Identical across 12 runs, as root and as `runner`, with and without `api2.cursor.sh` reachable. Time to response 0.48 to 0.65 s.

```json
{"protocolVersion":1,
 "agentCapabilities":{"loadSession":true,
   "mcpCapabilities":{"http":true,"sse":true},
   "promptCapabilities":{"audio":false,"embeddedContext":false,"image":true},
   "sessionCapabilities":{"list":{}}},
 "authMethods":[{"id":"cursor_login","name":"Cursor Login",
   "description":"Authenticate using existing Cursor login credentials. Run 'agent login' first if not logged in."}]}
```

`acp` is a hidden subcommand (`agent --help` doesn't list it; `agent acp --help` prints "Start the Cursor Agent as an ACP (Agent Client Protocol) server"). `mcpCapabilities` lists http and sse. Stdio is the ACP baseline every agent must support, so its absence here is expected. Whether the stdio entry is really spawned needs a session (Q3).

**Answer: CONFIRMED.** One auth method, `cursor_login`. It does not log in by itself (Q7), so the Connect screen can't rely on it.

## Q3 (R3): `session/new` without credentials

**What ran.** `initialize`, then `session/new` with `cwd: /workspace` and `mcpServers: [{name: "factory", command: "/usr/bin/node", args: ["/factory/mcp.mjs"], env: []}]`, then `session/list` and `session/load` of a made-up id. As root and as `runner`, plain and with `agent --force --trust --approve-mcps acp`.

```
0.54s <-ERR {"id":2,"error":{"code":-32000,"message":"Authentication required","data":{"message":"Authentication required. Please run 'agent login' first, then call authenticate() with methodId 'cursor_login'."}},"ms":13}
0.55s <-ERR {"id":3, ... same -32000 for session/list}
0.56s <-ERR {"id":4, ... same -32000 for session/load}
```

The same in all 8 runs on sandboxes 2 and 3. The MCP server never started (`/tmp/mcp-starts.log` was never created): the auth check runs before `mcpServers` is read. The three global flags parse in front of `acp` without error.

With a bad credential the failure is different and less clear:

```
CURSOR_API_KEY=key_0000spikebogus   session/new -> -32603 "Internal error" data.message "Failed to initialize session services"  (511 ms)
--api-key key_0000spikebogus        the same (581 ms)
CURSOR_AUTH_TOKEN=spikebogus        the same (460 ms)
```

**From the bundle (`178.index.js`), not run:**

- Modes: `agent` ("Full agent capabilities with tool access"), `plan` (read-only) and `ask` (no edits or commands). Set with `session/set_mode` or `session/set_config_option` with `configId: "mode"`. The `session/new` response carries `modes`, `models` and `configOptions`.
- Permissions: there are 7 `requestPermission` call sites. Under `--force`, tool calls are approved without asking, unless the team admin turned on auto-run controls without "run everything". In that case the agent falls back to the allow-list mode and asks the client. Web search and web fetch have their own permission path (options `allow-once`, `allow-always`, `reject-once`) and a separate setting, `autoAcceptWebSearch`, which defaults to `false`. The agent's **ask-question tool also comes in as `session/request_permission`**. Each answer is an `allow_once` option, and Skip is `__ask_question_skip__` (`reject_once`). A driver that picks the first `allow_*` option would answer the agent's question for it.
- Extension methods named in the ACP layer: `cursor/ask_question`, `cursor/create_plan`, `cursor/update_todos`, `cursor/task`, `cursor/generate_image`, `cursor/list_available_models`. The driver answers unknown requests with `-32601`, which is safe.
- The default `cli-config.json` written on first run has `"approvalMode": "allowlist"` and `"sandbox": {"mode": "disabled"}`.

**Answer.** Without credentials, `session/new` fails with `-32000 auth_required` as root and as `runner`, so the driver can tell "not connected" apart. A *bad* credential instead gives `-32603 Failed to initialize session services`, which the driver must map to "credential rejected". Whether `--force` and `--approve-mcps` take effect in ACP, which tools still prompt, and whether the stdio MCP server is spawned: **NEEDS CREDENTIAL, deferred to the live turn.**

## Q4 (R3): Auth without stdin

The CLI's own error text lists the inputs:

```
$ agent models
Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN.
```

| Input | Effect observed |
|---|---|
| `CURSOR_API_KEY` env | Read. A bad key gives `⚠ Warning: The provided API key is invalid. The API key was loaded from the CURSOR_API_KEY environment variable.` on `agent models`, and `-32603` on `session/new` |
| `--api-key <key>` before `acp` | The same `-32603` as the env var |
| `CURSOR_AUTH_TOKEN` env | Read. `agent status` then claims `"isAuthenticated": true, "hasAccessToken": true, "hasRefreshToken": true, "message": "Logged in (unable to fetch user details)"` even for a bogus token, so `status` doesn't validate it |
| Credential file | `$XDG_CONFIG_HOME/cursor/auth.json`, default `~/.config/cursor/auth.json` on Linux (`getAuthFilePath` in the bundle) |

The file is JSON with `accessToken`, `refreshToken`, `apiKey`, `bedrockCredentials` and `dpopKey`. `AGENT_CLI_CREDENTIAL_STORE` picks the store: `file`, `memory`, or default. The default first tries an OS secret store and falls back to the file when that write fails. The sandbox has no secret service, so set `file` to make it deterministic. The CLI also has `agent bedrock` ("Configure AWS Bedrock usage for CLI"), which is a third credential kind. It's out of scope here.

**Answer: CONFIRMED (mechanism).** Every input works without stdin. Whether a real key opens a session: **NEEDS CREDENTIAL.**

## Q5 (R3): Model selection

- `agent --model <id> acp` parses (`--model gpt-5` was accepted). The help text: "Model to use (e.g., gpt-5, sonnet-4-thinking). Parameterized models accept quoted bracket overrides, e.g. 'claude-opus-4-8[context=1m,effort=high,fast=false]'".
- ACP: `session/set_config_option` with `configId: "model"`, and `unstable_setSessionModel`, which calls the same code. `session/new` returns `models: {currentModelId, availableModels}` and model entries in `configOptions`.
- `cursor/list_available_models` (extension method) returned `-32000 Authentication required` without a credential. `agent models` and `agent --list-models` need auth too.

**Answer: CONFIRMED (mechanism).** The list is per account. **NEEDS CREDENTIAL** to read it.

## Q6 (R3): Usage reporting

The ACP layer has no `usage_update`, `usage`, `tokens` or `cost` strings. `prompt()` returns `{stopReason: "end_turn"}` or `{stopReason: "cancelled"}` and nothing else.

**Answer: CONFIRMED absent** from the code. It agrees with spike 01. Cost stays "unknown" for Cursor. A live confirmation that no `session/update` carries usage: **NEEDS CREDENTIAL.**

## Q7 (R4): Login without stdin or PTY

**What ran.** `NO_OPEN_BROWSER=1 agent login < /dev/null` through `exec`, with no PTY. It was held 75 s in sandbox 1, held 30 s as root and as `runner` in sandbox 2, and left running to give-up in sandbox 1.

```
[1s] Starting login process...
[1s] Authenticating with Cursor...
[1s] Waiting for browser authentication...
[1s] Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=<43-char base64url>&uuid=<uuid v4>&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true
pipe rc=124 after 75s        # still polling when timeout killed it
```

All four lines go to stdout; stderr is empty. Without `NO_OPEN_BROWSER` the base image's `/usr/bin/xdg-open` "succeeds" silently, and the text becomes `If your browser didn't open, use this link:` followed by the URL on its own line. So set `NO_OPEN_BROWSER=1` and parse the line that starts with `https://cursor.com/loginDeepControl?`.

The flow is PKCE plus polling. The challenge and uuid are made locally, the user opens the URL in their own browser, and the CLI polls `POST https://api2.cursor.sh/auth/poll` with `{uuid, verifier}`. From the bundle: at most 150 polls, waiting `min(1 s × 1.2^n, 10 s)` between them, which adds up to about 23.7 minutes. It gives up early after 3 consecutive non-404 errors. The hostlog showed 9 TLS connections to `api2.cursor.sh` in 75 s.

Long run in sandbox 1, started 17:05:50 UTC with nobody approving:

```
[0s] Open a browser and navigate to this link: https://cursor.com/loginDeepControl?...
[1449s] Login failed or timed out. Please try again.
[1449s] exited rc=1
```

It gave up after 1449 s (24.2 min), which matches the 23.7 min the poll schedule adds up to, plus request time. The process exits on its own with code 1, so a held exec ends without the driver having to kill it.

With `api2.cursor.sh` blocked (sandbox 3), the URL still prints, then:

```
[2s] Login failed or timed out. Please try again.
rc=1
```

**ACP `authenticate`** (`methodId: "cursor_login"`) can't replace this. Without `NO_OPEN_BROWSER` it "opened" the browser through `xdg-open` and waited with no response and no URL anywhere for 40 s. With `NO_OPEN_BROWSER=1` it failed at once with `-32602` and `"Failed to open browser for login. Please visit: https://cursor.com/loginDeepControl?..."`, and stopped. That error is thrown before the poll starts, so approving that URL logs nothing in.

**Where the credential lands.** After approval, `storeSession` writes the tokens to `~/.config/cursor/auth.json` (with `AGENT_CLI_CREDENTIAL_STORE=file`). The tokens are DPoP-bound. Refreshing calls `POST <backend>/oauth/token` with a DPoP proof signed by `dpopKey`, which is an ECDSA P-256 key kept in the same file. The key travels with the file, so copying the whole file to another machine should keep refresh working. This is inferred from the code and not observed. The refresh writes new tokens back, so the factory must download the file after each job, as it does for Codex.

**Answer: CONFIRMED headless.** A subscription login works through `exec`: capture the URL from stdout, show it to the user, and keep the exec open while the CLI polls for up to about 24 minutes. Completing the login, the exit code on success, and replaying the file in a fresh sandbox: **NEEDS CREDENTIAL** (a human approving in a browser).

## Q8 (R8): Egress

| Step | Hosts seen (hostlog) | Behavior with `api2.cursor.sh` blocked (sandbox 3) |
|---|---|---|
| install (tarball) | `downloads.cursor.com` | works |
| `agent --version` | none | works |
| `agent acp` start + `initialize` | 1 TLS connection to `api2.cursor.sh` (feature flags: `statsig-cache.json` appears only when it is reachable) | works, same response, 0.53 s |
| `session/new` unauthenticated | none beyond the above | same `-32000` |
| `session/new` with a bad key or token | `api2.cursor.sh` | (not run) |
| `agent status`, `agent models` | `api2.cursor.sh` | same output |
| `agent login` | `api2.cursor.sh` (polling) | URL prints, fails after 2 s, rc 1 |

No other host appeared in any run: no Statsig CDN, no Sentry, no `cursor.com`. Sandbox 2's allow-list of `downloads.cursor.com` and `api2.cursor.sh` behaved exactly like allow-all. `cursor.com` is reached only by the user's browser.

Hosts named in the bundle that a model turn may need. These are untested and need a credential: `api3.cursor.sh`, `api2direct.cursor.sh`, `repo42.cursor.sh` (repository indexing), `api.cursor.com`, and `api.statsigcdn.com` (named in the JS bundle). `--endpoint` / `CURSOR_API_ENDPOINT` (default `https://api2.cursor.sh`) moves the main backend.

**Answer: CONFIRMED for everything before a model call:** builder `downloads.cursor.com`, runtime and login `api2.cursor.sh`. The hosts of a model turn: **NEEDS CREDENTIAL, deferred to the live turn.** Start that turn with `api2.cursor.sh` only and add hosts as failures show.

---

## Effect on the design

- **Driver profile (proposed, the flags need a live turn to confirm):**
  ```ts
  export const CURSOR: HarnessProfile = {
    harness: "cursor",
    command: ["agent", "--force", "--approve-mcps", "acp"],
    env: { NO_OPEN_BROWSER: "1", AGENT_CLI_CREDENTIAL_STORE: "file", XDG_CONFIG_HOME: "/factory/creds/cursor-xdg" },
    modeAfterNew: null,      // default mode is "agent"
    user: "runner",
    cancelGraceMs: 30_000,
  };
  ```
  Add `CURSOR_API_KEY` for an API-key connection. For a subscription connection, write `auth.json` to `$XDG_CONFIG_HOME/cursor/auth.json`. Add `--model <id>` or call `session/set_config_option` with `configId: "model"` when a model is chosen. `IS_SANDBOX` has no counterpart: root and `runner` behave the same.
- **Permission answering must special-case the ask-question tool.** It arrives as `session/request_permission` with one `allow_once` option per answer. Under the factory's "allow" policy the driver would pick an answer itself. Answer it with `__ask_question_skip__` (or route it as a factory question), and keep auto-allow for real tool calls. `--force` can be silently disabled by a team admin's auto-run controls, so the driver must keep answering `request_permission` either way.
- **Error mapping.** `-32000` on `session/new` means "not connected". `-32603` with `data.message: "Failed to initialize session services"` means "credential rejected, or the backend is unreachable". Map both to a `failed_start` that names the Cursor connection.
- **Connect card for Cursor: two login types.**
  1. *API key*: paste a key, inject it as `CURSOR_API_KEY`.
  2. *Cursor subscription (browser link)*: a `connectLogin` sandbox runs `NO_OPEN_BROWSER=1 AGENT_CLI_CREDENTIAL_STORE=file agent login` under a held exec. The driver captures the `https://cursor.com/loginDeepControl?…` line from stdout and the dashboard shows it as a link. No code needs to be typed, because the URL carries the PKCE challenge. The link stays valid for about 24 minutes. On exit 0 the driver uploads `~/.config/cursor/auth.json`, which is stored encrypted and downloaded again in `finishJob` because the tokens refresh. This replaces "Cursor: API key only" in §8, spike 01 R4 and PRD §4.1. It is the same shape as the Codex and Grok device-code flow, except that there is no user code to show.
- **Egress lists.** Builder: add `downloads.cursor.com`. Job sandboxes for Cursor and the login sandbox: `api2.cursor.sh`, plus whatever the first live turn shows. `cursor.com` is not needed in any sandbox. Nothing that was called here needs disabling, because Statsig goes through `api2.cursor.sh` and is harmless when blocked.
- **Base snapshot.** Pin the tarball URL (`https://downloads.cursor.com/lab/2026.11.22-e9042b2/linux/x64/agent-cli-package.tar.gz`), extract it to `/opt/cursor-agent/<ver>`, link `/usr/local/bin/agent`, and add `agent --version` to `verify`. Budget +539 MB and about 4 s.
- **No usage.** Cost stays "unknown" for Cursor. The model-proxy design (§8) does not carry over: Cursor speaks Connect-RPC to its own backend with its own credential. `--endpoint` exists, but a metering proxy for it is not designed or tested, so the Cursor credential reaches the sandbox, as §8 already allows for other providers.
- **Nothing breaks "drive it like Claude over ACP" so far.** `initialize`, typed auth errors, `loadSession`, modes, model config, and permission requests all fit the existing driver. The checks still open for the first credentialed turn: stdio MCP injection, `session/load` replay, `session/cancel` time, which tools prompt under `--force`, and the runtime hosts.

## Resources and cleanup

3 sandboxes, 0 snapshots, 0 images. Sandboxes 2 and 3 were terminated at 17:10:50 UTC and sandbox 1 at 17:30:38 UTC. A `get` on each id at 17:32:05 UTC:

```
sandbox sbx-18p4gdc6qn7vf3r2c73cogd5g spike-p4-cursor-1 terminated terminatedAt 2026-11-30T17:30:38Z
sandbox sbx-18p4gdc6qqjou01pc739n2cp0 spike-p4-cursor-2 terminated terminatedAt 2026-11-30T17:10:50Z
sandbox sbx-18p4gdc6qqjutlv9c73fvmdbg spike-p4-cursor-3 terminated terminatedAt 2026-11-30T17:10:50Z
```

A list of non-terminated sandboxes named `spike-p4-cursor*` came back empty. Sandbox time was about 45 sandbox-minutes on the base plan, 30 of them for sandbox 1's login give-up run. No Cursor spend. The saved logs were checked for key-shaped strings (`rnd_`, `sk-`, JWT `eyJ`) and for the literal Render key: 0 hits. The login URLs in the logs hold one-time PKCE challenges that expired with their polls.
