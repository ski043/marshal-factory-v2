# Spike 05: Grok Build over ACP in a Render sandbox (R3, R4, R8)

Date: 2026-11-30, 17:00 to about 17:35 UTC. Account: "Jan's workspace", region oregon, plan `1c-2g`, Debian 12, Node 24.22.1 preinstalled. Grok Build CLI **1.0.92** (`grok 1.0.92 (b06756fd6256)`), the current stable on that day. SDK `@renderinc/sdk` 1.10.0. Client host: a laptop in Europe.

**No provider credential was used.** The operator does not hand out an xAI key or a Grok login for spikes. Every check that needs a model call stops at the point where the credential is needed, and this doc records what happens there. To get past the auth gate of `session/new` without a credential, some runs set `XAI_API_KEY=xai-spike-not-a-real-key`, a made-up string that no server accepts. It is not a credential; it only shows how the CLI behaves with a key present.

The scripts were throwaway instruments in a scratch directory outside the repo:

- `acp.mjs` is a dependency-free ACP v1 client (newline-delimited JSON-RPC over the agent's stdio). It answers `session/request_permission` with `allow_once` and logs every message with a timestamp.
- `mcp.mjs` is a dependency-free stdio MCP server with one tool, `report_stage(stage, summary)`, as in spike 02 S3. It logs each request it receives.
- `proxy.mjs` is a logging HTTP CONNECT proxy on `127.0.0.1:3128`. The agent ran with `HTTPS_PROXY` pointing at it, so every host the CLI tried to reach shows up in its log, whether the sandbox policy let it through or not. The CLI honours `HTTPS_PROXY` (its retries name a `tunnel error` when the proxy refuses).
- `sb.mjs` drives the Render SDK (create, exec, upload, snapshot, terminate).

The saved outputs were checked for key-shaped strings (`xai-` followed by a long token, `sk-`, bearer tokens): the only hit is the made-up `xai-spike-not-a-real-key`. Device user codes are masked as `XXXX-XXXX` below.

| Sandbox | Name | Network policy | Used for |
|---|---|---|---|
| `sbx-18p4gdc6qnbq9lscs73d7h20g` | spike-p4-grok-1 | allow-list `x.ai` | install, help output, snapshot source |
| `sbx-18p4gdc6qobnlot8c73cc7gm0` | spike-p4-grok-2 | deny-all | initialize, session/new, MCP, modes, cancel, load |
| `sbx-18p4gdc6qpheq1p3s73e1hmu0` | spike-p4-grok-3 | allow-all | host discovery, first device-auth run, npm install |
| `sbx-18p4gdc6qqe7lot8c73ccdshg` | spike-p4-grok-4 | allow-list `auth.x.ai` | device auth held until the code expired |
| `sbx-18p4gdc6qtpuq1p3s73e1t0vg` | spike-p4-grok-5 | allow-list `api.x.ai`, `cli-chat-proxy.grok.com`, `auth.x.ai` | runtime allow-list, `GROK_HOME`, base-URL override |

Sandboxes 2 to 5 were restored from snapshot `snp-dc6qnrlpjd1s73a7ore0` (250 MB), taken from sandbox 1 after the install, with `/root/.grok` removed so every run started with an empty Grok home.

## Verdicts

| # | Question | Verdict |
|---|---|---|
| 1 | Install on Linux, system-wide for `runner` | **CONFIRMED.** One static 208 MB binary. npm package `@xai-official/grok` or `https://x.ai/cli/…` |
| 2 | `initialize`: protocol, capabilities, auth methods | **CONFIRMED.** Protocol 1, `loadSession: true`, MCP http and sse (stdio always). Auth methods `grok.com`, plus `xai.api_key` when a key is present |
| 3 | `session/new` without credentials, MCP, modes, always-approve, root vs runner | **CONFIRMED.** Without a credential it fails with `-32000 Authentication required`. With a key present it succeeds, spawns the stdio MCP server and lists its tool. No permission modes. `--always-approve` and `_meta.yoloMode` both work, as root and as `runner` |
| 4 | Auth without stdin | **CONFIRMED** for the mechanisms (`XAI_API_KEY`, `GROK_HOME`, `GROK_AUTH_PATH`). **NEEDS CREDENTIAL** for a working login |
| 5 | Model selection | **CONFIRMED** (`session/set_config_option` and `session/set_model`). The advertised list is the built-in fallback. **NEEDS CREDENTIAL** for the account's real catalog |
| 6 | Usage reporting | **NEEDS CREDENTIAL.** Source and docs say tokens on every prompt and USD cost on API-key traffic only |
| 7 | `grok login --device-auth` with no stdin and no PTY | **CONFIRMED** for the start: URL and code in 0.56 s, polling with only `auth.x.ai` allowed, and an exit on its own after about 25 min. **NEEDS CREDENTIAL** for approval, where the file lands, refresh and copying |
| 8 | Minimal egress per step | **CONFIRMED** for every step before a model call. **NEEDS CREDENTIAL** for the hosts a real turn adds |

Grok runs headless. Nothing found here blocks the "drive it like Claude over ACP" plan; the differences are listed at the end.

---

## 1. Install

**What ran.** In sandbox 1 (allow-list `x.ai` only), as root:

```
curl -fsSL https://x.ai/cli/install.sh | bash -s 1.0.92
Installing Grok 1.0.92 (linux-x86_64)...
  Downloading grok 1.0.92...
  Binary linked to /root/.grok/bin/grok and /root/.grok/bin/agent.
Grok 1.0.92 installed to /root/.grok/bin/grok
  Symlinked /usr/local/bin/grok -> /root/.grok/bin/grok
  Symlinked /usr/local/bin/agent -> /root/.grok/bin/agent
rc=0  elapsed=2.79 s
```

`x.ai` alone was enough. The script reads the version pointer from `https://x.ai/cli/stable` (it said `1.0.92`), downloads `https://x.ai/cli/grok-<version>-linux-x86_64` (`.zst` or `.gz` when `zstd` or `gzip` exists; the base image has `gzip`), and falls back to `storage.googleapis.com/grok-build-public-artifacts/cli` when `x.ai` is unreachable. It publishes no checksum or signature: `.sha256`, `.sha256sum`, `.sig` and `.asc` next to the binary all return 404.

**The script's layout does not work for `runner`.** It puts the binary under `$HOME/.grok/downloads` and symlinks `/usr/local/bin/grok` to it. `/root` is mode 0700, so:

```
runuser -u runner -- /usr/local/bin/grok --version
runuser: failed to execute /usr/local/bin/grok: Permission denied
```

It also creates `/usr/local/bin/agent`, which is the binary name of the Cursor CLI. The script even has code that leaves `grok` and `agent` alone when the Cursor CLI has "switched" them. A base image with both harnesses must not let the Grok installer own `agent`.

**System-wide install that works.** Copy the binary to `/opt/grok/grok` (mode 755) and link `/usr/local/bin/grok` to it. `runuser -u runner -- grok --version` then prints `grok 1.0.92 (b06756fd6256)`. The binary is `ELF 64-bit LSB pie executable, x86-64, static-pie linked`, so it needs no shared libraries. `grok --version` takes 0.03 s. On disk it is 199 MB (`/opt/grok`).

**npm alternative.** `@xai-official/grok` 1.0.92 is on npm, maintained by `xai-security <security@x.ai>`, with per-platform optional dependencies (`@xai-official/grok-linux-x64` and five others), the same shape as the Claude adapter. `npm i --ignore-scripts @xai-official/grok@1.0.92` took 2.7 s and 57 MB of `node_modules`, and needs only `registry.npmjs.org`. The platform package holds `bin/grok.br`, the binary compressed with brotli (59 MB). Without the postinstall, `node_modules/.bin/grok` is a Node wrapper that decompresses the binary into `$GROK_HOME/bin` (default `~/.grok/bin`) on first launch and then runs it as a child process. That is 200 MB per user home and an extra Node process between the driver and the agent. Decompressing once at image build is better:

```
node -e "zlib.brotliDecompressSync(…grok-linux-x64/bin/grok.br)"   1.5 s
sha256  add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb   (the .br, decompressed)
sha256  add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb   (the binary from x.ai/cli)
```

Both channels ship the same binary. The npm route fits `provision/base.sh` as it is: the lockfile pins both packages with sha512 integrity, `npm ci --ignore-scripts` installs them, and one `node -e` line writes `/opt/factory/grok/grok-1.0.92`. The build adds no host beyond `registry.npmjs.org`.

**Bundled docs.** The first launch for a user extracts a 113 KB `README.md` and 28 user-guide pages into `$GROK_HOME`. The facts below marked "docs" come from those pages, version 1.0.92 (`02-authentication.md`, `05-configuration.md`, `14-headless-mode.md`, `15-agent-mode.md`, `26-config-reference.md`).

## 2. `initialize`

**Subcommand.** `grok agent --help` lists `stdio`, `headless`, `serve` and `leader`. Agent options go between `agent` and the mode: `--always-approve` (alias `--yolo`), `-m/--model`, `--reasoning-effort`, `--xai-api-base-url`, `--cli-chat-proxy-base-url`, `--leader`/`--no-leader`, `--debug-file`. `grok agent stdio --help` takes only `--debug`, `--debug-file` and `--leader-socket`. So the desk-research command `grok agent --always-approve stdio` is exactly right.

**Response** (sandbox 1, root, no credential; 63 ms):

```json
"protocolVersion": 1,
"agentCapabilities": {
  "loadSession": true,
  "promptCapabilities": {"image": true, "audio": false, "embeddedContext": true},
  "mcpCapabilities": {"http": true, "sse": true},
  "sessionCapabilities": {"list": {}, "resume": {}, "close": {}},
  "auth": {},
  "_meta": {"x.ai/fs_notify": true, "x.ai/hooks": {…}, "x.ai/capabilities": {…}}
},
"authMethods": [{"id": "grok.com", "name": "Grok", "description": "Sign in with Grok"}],
"_meta": {"agentVersion": "1.0.92", "defaultAuthMethodId": null,
          "modelState": {"currentModelId": "grok-4.6", "availableModels": [grok-4.6, grok-4.5]}, …}
```

With `XAI_API_KEY` set (and the key not rejected, see §4) the list grows to two entries:

```json
"authMethods": [
  {"id": "xai.api_key", "name": "xai.api_key", "description": "XAI_API_KEY or api_key/env_key in config.toml"},
  {"id": "grok.com", "name": "Grok", "description": "Sign in with Grok"}],
"defaultAuthMethodId": "xai.api_key"
```

`mcpCapabilities` doesn't list stdio, because stdio is the ACP baseline; §3 shows it works.

**Timing.** Warm: 40 to 63 ms. The first launch for a new `$GROK_HOME` takes 0.56 s, because it extracts the docs. With a key present and the network blocked (deny-all), `initialize` took 5.45 s, which is a key probe waiting to time out (§4). Under the runtime allow-list it took 0.31 to 0.38 s.

## 3. `session/new`

**Without a credential** (every user and policy tried: root and `runner`, deny-all, allow-all, the runtime allow-list):

```
RESP session/new (12 to 142 ms)
{"error":{"code":-32000,"message":"Authentication required","data":"no auth method id provided"}}
```

It fails before any MCP server starts (`mcp.mjs` never logged a start). The agent log says `No credentials found: no login token and no model api_key/env_key`. Before the error it emits `_x.ai/session/setup` notifications for the phases `auth`, `resolve_workspace`, `folder_trust`, `plugin_registry`, `mcp_merge`, `persistence_init` and `spawn_session_actor`. A session id is minted, but the session can't be used: a `session/prompt` to it gets `-32602 unknown session id`.

**With a key present** (stand-in key, deny-all, so it can't be rejected), `session/new` succeeds in 4.6 s. The time is a model-catalog fetch timing out. The response has `sessionId`, `models`, `configOptions` and `_meta`, and **no `modes`**:

```json
"configOptions": [
  {"id": "model", "category": "model", "type": "select", "currentValue": "grok-4.6",
   "options": [{"value": "grok-4.6"}, {"value": "grok-4.5"}]},
  {"id": "reasoning_effort", "category": "thought_level", "type": "select", "currentValue": "high",
   "options": [{"value": "xhigh"}, {"value": "high"}, {"value": "medium"}, {"value": "low"}]}]
```

**MCP.** The stdio entry `{name: "factory", command: "/usr/bin/node", args: ["/factory/mcp.mjs"], env: []}` worked as root and as `runner`:

```
_x.ai/mcp/init_progress {"total":1,"connected":0}
_x.ai/mcp/init_progress {"total":1,"connected":1}
_x.ai/mcp_initialized   {"mcpToolCount":1,"elapsedMs":27}
mcp.mjs log: recv initialize / recv notifications/initialized / recv tools/list
```

A wrong `command` path does not fail `session/new`. It shows up only on stderr, `ERROR Failed to spawn MCP server 'factory': No such file or directory (os error 2)`, and in `mcpToolCount: 0`. The driver should check `mcpToolCount` in `_x.ai/mcp_initialized`, or fail the turn when the report tool never gets called. Calling the tool needs a model turn: **NEEDS CREDENTIAL**.

**Always-approve.** Every `_x.ai/sessions/changed` notification carries a `yolo` flag:

| Launch | `session/new` `_meta` | User | `yolo` |
|---|---|---|---|
| `grok agent --always-approve stdio` | none | root | `true` |
| `grok agent --always-approve stdio` | none | runner | `true` |
| `grok agent stdio` | `{"yoloMode": true}` | runner | `true` |
| `grok agent stdio` | none | runner | `false` |

Root has no special case. There is nothing like Claude's `IS_SANDBOX`. `session/set_mode` with `bypassPermissions` returns `-32602 unknown mode id: bypassPermissions`, since Grok has no ACP modes. The docs say a session without either setting starts in "ask" mode and that deny rules and hooks still apply under always-approve. Whether a `session/request_permission` actually arrives without it needs a tool call, so **NEEDS CREDENTIAL**.

**Cancel** (stand-in key, deny-all, so the prompt was stuck in network retries): `session/cancel` sent 3.0 s after `session/prompt`, and the prompt resolved 10 to 20 ms later:

```json
{"stopReason":"cancelled","_meta":{"requestId":"…","totalTokens":1326,"modelId":"grok-4.6","cancellationCategory":"MidTurnAbort"}}
```

**Resume.** A new process ran `session/load` on a session from an earlier process. The replay came first, as `session/update` with `_meta.isReplay: true` (one `user_message_chunk` and one `turn_completed`). Then the MCP server reconnected (`mcpToolCount: 1`), and the load response arrived after 4.6 s. `session/list` returned the stored sessions. They live under `$GROK_HOME/sessions/<url-encoded cwd>/<session id>/` (`updates.jsonl`, `summary.json`, `tool_definitions.json`, …). Grok also offers `session/resume` and `session/close` (`sessionCapabilities`).

**Processes.** During a session the tree was `node acp.mjs` → `grok agent --always-approve stdio` → `node /factory/mcp.mjs`. No leader or daemon process was started (leader mode is off by default), and nothing was left running 8 s after SIGTERM.

**Network retries never end a turn.** A prompt whose model host is unreachable does not fail. It retries with backoff and reports each attempt as an x.ai extension notification:

```json
{"method":"_x.ai/session_notification","params":{"update":{"sessionUpdate":"retry_state","type":"retrying",
 "attempt":4,"max_retries":50,"reason":"request error: error sending request for url (https://api.x.ai/v1/responses): client error (Connect): operation timed out"}}}
```

After 60 s it was at attempt 4 of 50. A missing egress host or a dead proxy turns into a silent hang unless the driver watches `retry_state`.

## 4. Auth without stdin

**API key.** `XAI_API_KEY` in the agent's env adds the `xai.api_key` method (§2). At `initialize` the CLI probes the key against xAI. The agent log, with the made-up key and `api.x.ai` reachable:

```
auth: first-party API key probe  {"verdict":"Unusable","allows_advertise":false,"elapsed_ms":88,"timeout_ms":400,"attempts":1,"key_suffix":"t-a-real-key"}
auth: initialize() built auth_methods  {"methods":["grok.com"], …}
```

A rejected key is dropped without an error. `initialize` then offers only `grok.com`, and `session/new` fails with the same `-32000 Authentication required` as when no key is set. With the network blocked, the probe can't answer and the key counts as usable, so `session/new` succeeds and the first prompt hangs in retries (§3). The probe also writes the last 12 characters of the key (`key_suffix`) to `$GROK_HOME/logs/unified.jsonl`.

**Config dir and credential file.** Both env vars are honoured, as the agent log shows:

```
GROK_HOME=/factory/creds/grok       → "path":"/factory/creds/grok/auth.json"   (and docs, logs, sessions, config.toml move there too)
GROK_AUTH_PATH=/factory/creds/auth.json → "path":"/factory/creds/auth.json"    ($GROK_HOME stays ~/.grok)
```

Every launch logs `AuthManager::new` with `GROK_HOME`, `GROK_AUTH_PATH` and `GROK_AUTH`. The binary also reads `GROK_AUTH` (the docs list it with `XAI_API_KEY` as a "credential variable"), `GROK_DEPLOYMENT_KEY` and `GROK_AUTH_PROVIDER_COMMAND`. The docs describe the `auth.json` format as `{"<scope url>": {"key": "<token>", …}}`, with the scope `https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828` for the device and browser logins.

**Precedence (docs, `02-authentication.md`).** A per-model `api_key`/`env_key` in `config.toml` wins, then a session token from `auth.json`, then `XAI_API_KEY`. A stored login therefore beats the API key, as spike 01 said.

**External auth provider (docs).** `GROK_AUTH_PROVIDER_COMMAND` names a program that prints a token on stdout (bare, or JSON with `access_token`, `refresh_token`, `expires_in`). Grok runs it at sign-in and again before expiry, with `GROK_AUTH_EXPIRED=1` on a headless refresh. That is a third way to hand the agent a credential the factory controls. It is not needed for the first version.

**`authenticate` over ACP.** `authenticate {"methodId":"grok.com"}` without a credential sent no notification, printed nothing on stderr, contacted `auth.x.ai`, and had not answered after 45 s. The docs list `x.ai/auth/get_url` and `x.ai/auth/submit_code` extension methods. The driver does not need either: it never calls `authenticate`, and logins happen in the separate `connectLogin` sandbox with the CLI (§7).

**NEEDS CREDENTIAL.** That a real key or a real `auth.json` makes `session/new` succeed. That `GROK_AUTH_PATH` pointing at a file in `/factory/creds` works when the file is owned by another user (it is read by `runner`).

## 5. Model selection

`initialize._meta.modelState`, `session/new.models` and the `model` config option all list `grok-4.6` (default, "SpaceXSI's latest frontier model", 500,000 context tokens, efforts `xhigh`, `high`, `medium`, `low`) and `grok-4.5` (500,000, `high`, `medium`, `low`). In these runs that is the CLI's built-in list: the log says `model catalog refresh failed {"had_real_catalog":false}` and schedules up to 5 retries, because there is no credential. A signed-in account may see a different list.

Changing it per session (stand-in key, deny-all):

```
session/set_config_option {configId:"model", value:"grok-4.5"}          16 ms → currentValue "grok-4.5"
session/set_config_option {configId:"reasoning_effort", value:"low"}     1 ms → currentValue "low"
session/set_model {modelId:"grok-4.6"}                                   7 ms → {"_meta":{"model":{"Ok":"grok-4.6"}}}
```

Each change also arrives as a `config_option_update` `session/update`. The model can also be fixed at launch with `grok agent -m <id> stdio`.

## 6. Usage reporting

**Measured without a model call.** The `session/prompt` response carries `_meta.totalTokens` (1,324 to 1,326 on the cancelled prompts, which is the request built before any byte left the machine), `_meta.modelId` and `_meta.requestId`. No `usage_update` arrived, because no model call finished.

**From the binary.** It contains the ACP `usage_update` variant (with `used`, `size` and `amount`), a log format `usage_update used=… size=…`, and the field names `costUsd`, `costUSD`, `total_cost_usd_ticks`, `cachedReadTokens` and `thoughtTokens`.

**From the docs (`14-headless-mode.md`).** ACP `_meta.usage` (`PromptUsage`) on the prompt response holds the full prompt tokens. Cost is reported "only when the server reported a complete cost", and "Cost is stamped for API-key traffic today; pool/OAuth paths often omit it". The ticks unit is 1 USD = 10^10 ticks. `grok usage <session id>` prints a session's stored tokens and cost.

**NEEDS CREDENTIAL.** Whether ACP `usage_update` carries `cost`, whether it is cumulative per session like Claude's, and what a subscription login reports. Expect a subscription turn to have tokens without a cost, so the factory computes cost from tokens or shows it as unknown, the same as Codex.

## 7. Device login without stdin (R4)

**What ran.** `runuser -u runner -- timeout 75 grok login --device-auth` through `exec` in sandbox 3 (allow-all). Each output line got a timestamp. `/proc/self/fd/0` was `/dev/null` and `tty` said `not a tty`:

```
17:05:21.423  (start)
17:05:21.982  To sign in, open this URL in your browser:
17:05:21.987    https://accounts.x.ai/oauth2/device?user_code=XXXX-XXXX
17:05:22.020    (Could not open browser automatically — open the URL above manually.)
17:05:22.022  Confirm this code in your browser:
17:05:22.024    XXXX-XXXX
17:05:22.027  ESC[90mOnly continue with a code you requested. Don't share it with anyone.ESC[0m
17:05:22.029  Waiting for authorization...
exit=124 at 17:06:36 (killed by timeout; it was still polling)
```

The URL and code arrive on stdout 0.56 s after the start. The URL already carries the code (`verification_uri_complete`). One line has ANSI color codes, which the driver must strip. Nothing was written to `$GROK_HOME` except `docs`, `logs` and `memtrace`. The proxy saw exactly one connection, `CONNECT auth.x.ai:443`. The CLI keeps one connection open and polls over it.

**Code lifetime.** `https://auth.x.ai/.well-known/openid-configuration` names `device_authorization_endpoint: https://auth.x.ai/oauth2/device/code`. One request to it with the CLI's client id (`b1a00492-073a-47ea-816f-4c329264a828`, from the binary and `install.sh`) returned `verification_uri: https://accounts.x.ai/oauth2/device`, `expires_in: 1800` and `interval: 5`. A code is good for 30 minutes and the CLI polls every 5 s.

**Held to expiry.** Sandbox 4, allow-list `auth.x.ai` only, `timeout 2000 grok login --device-auth` as `runner`:

```
17:07:10  start; URL and code printed at 17:07:10 to 17:07:11, then "Waiting for authorization..."
17:31:xx  the local client's exec stream dropped (undici "other side closed"); the command kept running in the sandbox, as in spike 02 S1
17:32:14  `pgrep -f "grok login"` still finds the process
17:32:29  the process is gone; `timeout 2000` would have killed it at 17:40:30
          $GROK_HOME holds only docs, logs, memtrace; no auth.json
```

`auth.x.ai` alone was enough for the whole wait. The login ended on its own about 25 minutes after it started, earlier than the code's 30-minute `expires_in` and well before the outer timeout. Its last output line and exit code were lost with the dropped exec stream, so why it stopped at 25 minutes is not known. The point that matters for the design holds: it does not poll forever. `connectLogin` should still set its own deadline (25 minutes, or the countdown it shows) and treat "process exited with no `auth.json`" as "code expired, start again".

**Where the credential lands (docs, not measured).** `$GROK_HOME/auth.json`, or the file `GROK_AUTH_PATH` names, written with mode 0600. Tokens refresh in the background through the stored `refresh_token`, and a running agent picks up a changed `auth.json` on its next API call. A credential without a server-given expiry is treated as valid for 30 days.

**NEEDS CREDENTIAL.** Approving a code, the exit code and output after approval, the file's real contents, whether a refresh rewrites the file during a turn, and whether a file copied to another machine works there. The docs say nothing about a token bound to one machine. `auth.json` holds tokens only, and the machine's `agent_id` is a separate file.

## 8. Egress (R8)

Each step ran under the logging proxy. Under deny-all nothing resolves (`curl: (28) Resolving timed out`), unlike an allow-list, where a blocked host resolves and the connection is reset. The deny-all proxy log therefore lists every host the CLI tried, and the allow-list runs confirm which ones the steps need.

| Step | Hosts the CLI contacted | Needed? | Evidence |
|---|---|---|---|
| Install, script or direct download | `x.ai` | yes (or `storage.googleapis.com` as the script's fallback) | sandbox 1, allow-list `x.ai` only, rc 0 |
| Install, npm | `registry.npmjs.org` | yes | sandbox 3 |
| `initialize`, `session/new`, no credential | `cli-chat-proxy.grok.com` (model catalog, in the background) | no. Both answered in milliseconds under deny-all | sandboxes 2, 3, 5 |
| `initialize` with `XAI_API_KEY` | `api.x.ai` (key probe and catalog) | yes for a useful check. Without it the probe fails and the key counts as usable (below) | sandbox 5: 3 connections to `api.x.ai`, nothing else |
| Prompt, API key | `api.x.ai` (`POST /v1/responses`) | yes | retry reason in §3 |
| Prompt, subscription login | `cli-chat-proxy.grok.com`, `auth.x.ai` (refresh) | inferred, **NEEDS CREDENTIAL** | the binary's default chat URL is `https://cli-chat-proxy.grok.com/v1`; refresh goes to the issuer `auth.x.ai` |
| `grok login --device-auth` | `auth.x.ai` | yes, and enough | sandboxes 3 and 4 |

Under deny-all a key is not rejected but counted as usable (the probe times out), and the session starts. Under an allow-list without `api.x.ai`, the probe fails fast the same way. So a missing `api.x.ai` shows up only at the first prompt, as endless `retry_state`.

**Hosts the CLI tried that no step needs.** `x.ai` once, in the first API-key run in deny-all, and never again in later runs or other sandboxes. The installer reads `x.ai/cli/stable` and the docs say `cli.auto_update` (default on) checks for updates at launch, so it is most likely the update check (inferred). `GROK_DISABLE_AUTOUPDATER=1` turns it off (docs).

**Hosts in the binary that never showed up.** `api.mixpanel.com` (product analytics), `code.grok.com` (session sharing and feedback), `storage.googleapis.com` (trace upload, installer fallback), `accounts.x.ai` (the page the user opens), and Cursor's `api2.cursor.sh` and `api.cursor.com` (the `grok worker` command). The agent log shows telemetry off by default: `trace.upload.decision {"telemetry_mode":"false","telemetry_source":"default","uploads_enabled":false}`. A signed-in account can receive remote settings that change this (docs). Set `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1` so it stays off whatever the account says (docs). These env vars were not tested against a real account.

**Base-URL override.** `grok agent --always-approve --xai-api-base-url https://factory-proxy.example.com/api/xai/v1 stdio` with a key sent the key probe, the catalog fetch and the prompt to the override. The prompt's retries named `https://factory-proxy.example.com/api/xai/v1/responses`. One connection still went to `api.x.ai`, purpose unknown. API-key traffic can therefore go through a factory proxy, but it speaks the OpenAI-style Responses API (`/v1/responses`), not Anthropic Messages. The docs also offer `GROK_CLI_CHAT_PROXY_BASE_URL` for the subscription path, but that path still sends the user's own login token, so the token is in the sandbox either way.

---

## Effect on the design

- **Install (base image).** Add `@xai-official/grok` and `@xai-official/grok-linux-x64`, pinned at 1.0.92, to the `/opt/factory` manifest that `base.sh` installs with `npm ci --ignore-scripts`. Decompress `grok-linux-x64/bin/grok.br` once with Node's `zlib.brotliDecompressSync` to `/opt/factory/grok/grok-1.0.92`, mode 755. Link `/usr/local/bin/grok` to it, and check the sha256 (`add4d201…ceacb` for 1.0.92). Do not run `install.sh` and do not create `/usr/local/bin/agent`, which belongs to the Cursor CLI. Builder egress: `registry.npmjs.org` only. This adds about 200 MB to the snapshot.
- **Launch.** `grok agent --always-approve stdio` as `runner`, cwd `/workspace`. Also send `_meta: {"yoloMode": true}` on `session/new` and `session/load`. There is no `set_mode` step and no `IS_SANDBOX` equivalent. The driver still answers `session/request_permission` itself.
- **Driver env.** `GROK_DISABLE_AUTOUPDATER=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`, plus one credential. For an API key: `XAI_API_KEY`. For a subscription login: `GROK_AUTH_PATH=/factory/creds/grok/auth.json`. Use `GROK_AUTH_PATH`, not `GROK_HOME`. `GROK_HOME` also holds `sessions/`, which `session/load` needs on the next turn, and logs that contain the key suffix. Keep `GROK_HOME` at `~runner/.grok` and the credential alone in `/factory/creds`.
- **`HarnessProfile` for Grok.** `command: ["grok", "agent", "--always-approve", "stdio"]`, `modeAfterNew: null`, `user: "runner"`. Read the model and effort from `configOptions` and set them with `session/set_config_option`.
- **Connect card login types.** Two. (1) **xAI API key** (`XAI_API_KEY`, from console.x.ai). (2) **Grok subscription, device code**: the `connectLogin` sandbox runs `grok login --device-auth`, the driver scrapes the `https://accounts.x.ai/oauth2/device?user_code=…` line and the code (strip ANSI), and the card shows both with a countdown of at most 25 minutes (the CLI gave up after about 25 of the code's 30). After approval it downloads `$GROK_HOME/auth.json`, seals it, and writes it back after each job. A stored login beats an API key, so the card should store only one of the two per connection. This matches architecture §8. The approval and refresh steps still need a credential to verify.
- **Validating a credential.** A rejected API key causes no error of its own. It disappears from `authMethods` and `session/new` fails with `-32000 Authentication required`. The Connect check should run `initialize` and `session/new` in a sandbox with the runtime egress, and report `-32000` as "credential rejected or missing".
- **Egress.** connectLogin sandbox: `auth.x.ai`. Job sandbox, API key: `api.x.ai` (`cli-chat-proxy.grok.com` is contacted for the catalog but was not needed). Job sandbox, subscription: `cli-chat-proxy.grok.com` and `auth.x.ai` (inferred; confirm on the first live turn). Not needed: `x.ai`, `api.mixpanel.com`, `code.grok.com`, `accounts.x.ai`, `storage.googleapis.com`, the Cursor hosts.
- **Model proxy.** The factory's Anthropic proxy does not cover Grok. API-key traffic can be pointed at a factory route with `--xai-api-base-url` (OpenAI-style `/v1/responses`), which would keep `XAI_API_KEY` out of the sandbox. It needs its own request schema, meter and price table, and one `api.x.ai` call still bypassed it. A subscription login puts the user's token in the sandbox in any case, as §8 already accepts for subscription logins.
- **Things that break "drive it like Claude".** None blocks the plan. Each needs driver code:
  1. An unreachable model host never fails the prompt. It retries up to 50 times and reports only `_x.ai/session_notification` `retry_state`. Turn those into events, and fail the turn after N attempts or a deadline.
  2. Grok sends many `_x.ai/*` notifications (`session/setup`, `sessions/changed`, `queue/changed`, `mcp/*`, `prompt_complete`). The normalizer must ignore unknown methods and read only `session/update`, plus `retry_state` and `mcp_initialized`.
  3. A bad MCP `command` fails only on stderr. Check `mcpToolCount` in `_x.ai/mcp_initialized`.
  4. Replayed history after `session/load` is marked `_meta.isReplay: true` and arrives before the load response. "Ignore updates until the load resolves" still works.
  5. Cost is probably missing on subscription turns. Treat it as "unknown" or compute it from tokens.
  6. Never call ACP `authenticate`. It blocked for 45 s with no output.
- **Still to run with a credential (the first live turn).** A real prompt that calls `report_stage`. `usage_update` contents and cost on both auth types. A permission request without always-approve. Approving a device code and the resulting `auth.json`. Refresh during a turn. Running a copied `auth.json` on another sandbox. The real model catalog. The final runtime host list for each auth type.

## Resources and cleanup

Created: 5 sandboxes (at most 4 alive at once) and 1 snapshot. The scripts logged every id to a resources file. Sandboxes 1, 2, 3 and 5 were terminated at 17:14 to 17:18, sandbox 4 at 17:32:48 after the device-code run, and then the snapshot was deleted. Verification afterwards, via `get` per recorded id plus `list` calls:

```
sandbox sbx-18p4gdc6qnbq9lscs73d7h20g spike-p4-grok-1 terminated 2026-11-30T17:14:22Z
sandbox sbx-18p4gdc6qobnlot8c73cc7gm0 spike-p4-grok-2 terminated 2026-11-30T17:17:49Z
sandbox sbx-18p4gdc6qpheq1p3s73e1hmu0 spike-p4-grok-3 terminated 2026-11-30T17:17:50Z
sandbox sbx-18p4gdc6qqe7lot8c73ccdshg spike-p4-grok-4 terminated 2026-11-30T17:32:48Z
sandbox sbx-18p4gdc6qtpuq1p3s73e1t0vg spike-p4-grok-5 terminated 2026-11-30T17:17:51Z
non-terminated spike-p4-grok sandboxes: []
spike-p4-grok snapshots: []
```

**Cost.** About 85 sandbox-minutes on `1c-2g`, 32 of them from sandbox 4 waiting out the device code. No model spend: no prompt reached a model.
