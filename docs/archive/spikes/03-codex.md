# Spike 03: Codex over ACP, without a provider credential

Date: 2026-11-30, 17:00 to 17:30 UTC. Account: "Jan's workspace", default sandbox group, Render's default base image (Debian 12, Node v24.22.1, npm 11.19.1, x86_64). SDK `@renderinc/sdk` 1.10.0. Adapter `@agentclientprotocol/codex-acp` 2.12.1, which pulls `@openai/codex` 0.172.0 (`codex-cli 0.172.0`) and `@agentclientprotocol/sdk` ~2.9.1.

**No OpenAI key and no ChatGPT login were used.** Every check that needs a model call stops at the auth error, and this doc records that error. Two stand-ins let the session layer run without a credential:

- A fake API key (`not-a-real-key-0000`). `codex` stores it without checking it ("Authentication is checked when you send a request"), so `session/new` succeeds and the first model call fails with 401.
- A fake upstream on `127.0.0.1:9999` for the `gateway` auth method. It records each request and answers 401.

The scripts were throwaway instruments in `/private/tmp/claude-501/p4-spike-codex/` and are not part of the repo. They are:

- `probe.mjs`, a raw ACP v1 JSON-RPC client in the shape of `packages/driver/src/bin/acp.ts`. It advertises no `fs` and no `terminal` capabilities. Some scenarios also advertise `elicitation.url` and `auth._meta.gateway`.
- `mcp.mjs`, a stdio MCP server with one `report_stage` tool. It logs every method it gets.
- `proxy.mjs`, a logging CONNECT proxy, set as `HTTPS_PROXY` to list the hosts the CLI dials.
- `fakeup.mjs`, the recording fake upstream.
- `logs.mjs`, which reads Codex's own log database (`$CODEX_HOME/logs_2.sqlite`).

The Render key was loaded into process env only. The saved logs were checked for `sk-` and the fake key before this doc was written.

Sandboxes (all named `spike-p4-codex-<n>`). All were terminated, and snapshot `snp-dc6qo257mf6000bu2vf0` was deleted. A final `sandboxes.list` over every live status showed no `spike-p4-codex` sandbox, and the group's snapshot list showed no `spike-p4-codex` snapshot.

| n | id | Network policy | Used for |
|---|---|---|---|
| 1 | `sbx-18p4gdc6qnuavcj2c73euask0` | builder allow-list (`registry.npmjs.org`, GitHub hosts, `deb.debian.org`) | install, then filesystem snapshot `snp-dc6qo257mf6000bu2vf0` (355 MB) |
| 2 | `sbx-18p4gdc6qo6mq1p3s73e1e21g` | `deny-all` | every ACP call and login without network |
| 3 | `sbx-18p4gdc6qrkl9fdbs73f0i7v0` | `allow-all` plus the CONNECT proxy | host discovery, device code, gateway, `session/load` |
| 4 | `sbx-18p4gdc6quqjl550s73b7l6t0` | `registry.npmjs.org`, `auth.openai.com`, `api.openai.com` | minimal allow-list check, registry-only install |
| 5 | `sbx-18p4gdc6r05q9lscs73d8abbg` | `auth.openai.com`, `api.openai.com`, `chatgpt.com` | `chatgpt.com` effect, plugin sync off |

| Question | Verdict |
|---|---|
| 1. Install | **CONFIRMED.** One package. It bundles the `codex` binary. 9.4 s, 447 MB, `registry.npmjs.org` only |
| 2. `initialize` | **CONFIRMED.** Protocol 1, `loadSession`, resume/list/fork, MCP http + stdio (no sse), 2 to 4 auth methods depending on client capabilities |
| 3. `session/new` without credentials | **CONFIRMED (fails).** `-32000 Authentication required` in about 20 ms. The MCP server is not spawned. With a stored key, it succeeds as root and as `runner` and loads the MCP tool list. The prompt **NEEDS CREDENTIAL** |
| 4. Auth selection and injection | **CONFIRMED.** `CODEX_API_KEY` over `OPENAI_API_KEY`, `$CODEX_HOME/auth.json`, `DEFAULT_AUTH_REQUEST`. No stdin is needed on any path |
| 5. Model selection | **CONFIRMED.** `model` and `reasoning_effort` config options, listed without credentials. Whether a given account may use a model **NEEDS CREDENTIAL** |
| 6. Usage reporting | **CONFIRMED from source:** tokens only, no cost. The live values **NEED CREDENTIAL** |
| 7. Device login without stdin or PTY | **CONFIRMED.** URL and code print at 0.4 s. The process stays alive and silent. Approval **NEEDS CREDENTIAL** (not done, by design). The ACP path (`authenticate` + URL elicitation) works too |
| 8. Where the credential lands, refresh | **CONFIRMED** for the API key (`auth.json`, mode 0600). The ChatGPT token shape and refresh **NEED CREDENTIAL**, and are inferred from the binary |
| 9. Egress | **CONFIRMED** for everything up to the model call. API key: `api.openai.com` + `chatgpt.com`. ChatGPT: `auth.openai.com` + `chatgpt.com`. Gateway: only the gateway host |

Nothing blocks "drive Codex like Claude over ACP". Codex runs headless over stdio with no TTY.

---

## 1. Install

**What ran.** `install.sh` in sandbox 1, written in the style of `base.sh`:

```
npm --no-fund --no-audit --no-update-notifier --loglevel=error install --prefix /opt/factory --ignore-scripts
```

The manifest was `{ "dependencies": { "@agentclientprotocol/codex-acp": "2.12.1" } }`.

**npm today.**

| Package | Version | Notes |
|---|---|---|
| `@agentclientprotocol/codex-acp` | **2.12.1** (latest, 2026-11-26), `preview` 2.12.2-preview.2 | bin `codex-acp`. Depends on `@openai/codex ^0.172.0`, `@agentclientprotocol/sdk ~2.9.1`, `zod`, `open`, `diff`, `cross-spawn`, `vscode-jsonrpc`. **No install scripts** |
| `@openai/codex` | 0.172.0 | bin `codex`. Native binary in the optional dependency `@openai/codex-linux-x64` (`npm:@openai/codex@0.172.0-linux-x64`). No install scripts |
| `@zed-industries/codex-acp` | 0.16.0 (2026-11-17) | the old Zed adapter, separate native packages. Not used |

The desk research's package name is right. The adapter **bundles `codex`**, so `@openai/codex` needs no separate install. `CODEX_PATH` overrides it.

**Evidence.**

```
node v24.22.1 npm 11.19.1 uname x86_64 os Debian GNU/Linux 12 (bookworm)
added 25 packages in 10s
npm install ms: 9674
447M  /opt/factory/node_modules
429M  /opt/factory/node_modules/@openai/codex-linux-x64
2.3M  /opt/factory/node_modules/@agentclientprotocol/codex-acp
5.5M  /opt/factory/node_modules/@agentclientprotocol/sdk
@agentclientprotocol/codex-acp 2.12.1
codex-cli 0.172.0
321244472  .../vendor/x86_64-unknown-linux-musl/bin/codex
 69339672  .../bin/codex-code-mode-host
 40481312  .../codex-resources/voice/bin/codex-voice-host
```

- `--ignore-scripts` is safe, because nothing in the tree needs a postinstall. The binary is a static musl build.
- Sandbox 4 allowed only `registry.npmjs.org` of the install hosts. The same install took **9358 ms** there (`added 25 packages in 8s`). So the install needs no host beyond the npm registry.
- The filesystem snapshot after the install was 355 MB.
- Disk is about 10 times Claude's adapter. Most of it is the 321 MB `codex` binary, plus a voice host and a code-mode host that the factory doesn't use.

**Gotcha found during the install.** Running `codex --version` or `codex-acp --version` as root at build time creates `/root/.codex/` with an `installation_id`. That id then ships in the snapshot, so every job would share it. The base build must not run Codex outside a throwaway `CODEX_HOME`, or it must delete `/root/.codex` before the snapshot.

## 2. `initialize`

**What ran.** `probe.mjs` in sandbox 2 (`deny-all`), as root, with `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`. That is what the driver sends today. `initialize` answered in **230 to 350 ms** across all runs, with no network.

```json
{"protocolVersion":1,
 "agentInfo":{"name":"@agentclientprotocol/codex-acp","title":"Codex","version":"2.12.1"},
 "agentCapabilities":{"auth":{"logout":{},"status":{}},"providers":{},"loadSession":true,
   "promptCapabilities":{"embeddedContext":true,"image":true},
   "sessionCapabilities":{"resume":{},"list":{},"close":{},"delete":{},"fork":{},"options":{},"title":{},
                          "additionalDirectories":{},"systemPrompt":{}},
   "mcpCapabilities":{"acp":true,"http":true,"sse":false},"_meta":{"authStatus":{}}},
 "authMethods":[
   {"id":"api-key","name":"API Key","description":"Use an API key to authenticate","_meta":{"api-key":{"provider":"openai"}}},
   {"id":"chat-gpt","name":"ChatGPT","description":"Use ChatGPT to authenticate"}],
 "_meta":{"steering":{"supported":true}}}
```

**The auth methods depend on the client.** The source is `getCodexAuthMethods` in `dist/index.js`, and each case was run:

| Condition | Methods |
|---|---|
| Driver's capabilities today | `api-key`, `chat-gpt` |
| Plus `NO_BROWSER=1` | `api-key` only |
| Plus `clientCapabilities.elicitation.url` | adds `chat-gpt-device-code`: "ChatGPT (device code)", "Sign in to ChatGPT by opening a verification page and entering a one-time code" |
| Plus `clientCapabilities.auth._meta.gateway: true` | adds `gateway`: "Custom model gateway", "Use a custom gateway to authenticate and access models", `_meta.gateway = { protocol: "openai", restartRequired: "false" }` |

`chat-gpt` is a browser login: it calls `open()` on an auth URL with a localhost callback. It can't work in a sandbox. Set `NO_BROWSER=1` to hide it.

Other notes:

- `promptCapabilities.audio` is absent.
- MCP over `sse` is not supported, but stdio, http, and MCP-over-ACP (`acp: true`) are.
- `_meta.steering` means a mid-turn input extension exists (`_session/steering`). The factory doesn't need it, because it steers with cancel plus prompt.

## 3. `session/new` without credentials

**No credential (sandbox 2, root).**

```
{"ms":291,"dir":"out","id":2,"method":"session/new","params":{"cwd":"/workspace","mcpServers":[{"name":"factory","command":"/usr/bin/node",...}]}}
{"ms":310,"dir":"in","id":2,"error":{"code":-32000,"message":"Authentication required"}}
{"ms":312,"dir":"in","method":"_auth/status_update","params":{"authStatus":{"kind":"none","label":"Not logged in"}}}
{"ms":312,"dir":"in","method":"auth/status_update","params":{"state":"unauthenticated"}}
```

The call fails 19 ms after the request, with ACP `auth_required` (`-32000`). The MCP server is **never spawned**: the `mcp-calls.jsonl` log was never created. The adapter checks auth before it creates the thread, and it logs in with `DEFAULT_AUTH_REQUEST` if one is set.

**What works without a credential.** `session/options { cwd }` answered in 22 ms with the full mode list and config options (section 5). `providers/list` and `auth/status` also work. A Connect or settings screen can therefore show models and modes before any login.

**With a stored (fake) key.** Same probe, with `/home/runner/.codex/auth.json` written by hand (section 4). It ran as `runuser -u runner`, then as root with `CODEX_API_KEY` + `DEFAULT_AUTH_REQUEST={"methodId":"api-key"}`. Both succeeded.

```
{"ms":337,"dir":"in","method":"auth/status_update","params":{"state":"authenticated","accounts":[{"label":"OpenAI API key","active":true}]}}
{"ms":15668,"dir":"in","id":2,"result":{"sessionId":"01a22d6b-888e-76f0-...","models":{...},"modes":{...},"configOptions":[...]}}
{"ms":15685,...,"sessionUpdate":"available_commands_update",...}
{"ms":23679,...,"sessionUpdate":"config_option_update",...}     <- after session/set_mode agent-full-access
{"ms":23680,"dir":"in","id":3,"result":{}}
```

MCP log, as `runner` (uid 1001). The server was spawned and listed:

```
{"uid":1001,"event":"spawned","argv":[]}
{"uid":1001,"method":"initialize","id":0}
{"uid":1001,"method":"notifications/initialized","id":null}
{"uid":1001,"method":"tools/list","id":1}
```

- The tool list loads at `session/new`, before any prompt. No ACP notification reports it; the evidence is the MCP server's own log. A `tools/call` of `report_stage` needs a model turn, so it **NEEDS CREDENTIAL**.
- Root works the same as `runner`. There is no root guard like Claude's `IS_SANDBOX`. `session/set_mode agent-full-access` returned `{}` as root and as `runner`. The prompt that followed ran with `approval_policy=Never sandbox_policy=danger-full-access`, per Codex's log.

**Modes.** `read-only`, `workspace-write`, `agent` ("Auto review", the default), and `agent-full-access` ("Full access").

**Why `session/new` took 15.4 s under `deny-all`.** Codex's log shows the model catalog refresh timing out three times, once each at 0, 5 and 10 s:

```
  5083ms ERROR codex_models_manager::manager failed to refresh available models: request timed out
```

| Network | `session/new` time |
|---|---|
| `deny-all` | 15.1 to 15.4 s |
| allow-list without `chatgpt.com` | 9.4 s (connection refused, about 3 s per try) |
| allow-list with `chatgpt.com` | 0.7 to 1.9 s |
| `allow-all` | about 1.8 s |
| `gateway` auth | about 0.1 s for the app-server's `thread/start` |

**The first prompt without a real credential** (fake key, sandboxes 3 and 4):

```
{"ms":19370,...,"agent_message_chunk","content":{"type":"text","text":"Warning: Falling back from WebSockets to HTTPS transport. unexpected status 401 Unauthorized: Incorrect API key provided: not-a-re*******0000. ..., url: wss://api.openai.com/v1/responses, ..."}}
{"ms":26585,...,"session_info_update","_meta":{"codex":{"threadStatus":{"type":"systemError"}}}}
{"ms":26606,"dir":"in","id":4,"error":{"code":-32000,"message":"Authentication required"}}
```

- The 401 arrives as an `agent_message_chunk` warning. The adapter retries 5 times. Then `session/prompt` itself fails with `-32000` about 15 s after the prompt was sent.
- The adapter writes a stack trace to stderr (`[SYSTEM_ERROR] Prompt for session ... failed: RequestError: Authentication required`).
- **A bad key surfaces as `auth_required` on `session/prompt`, not as a model error.** A real turn **NEEDS CREDENTIAL, deferred to the live turn.**
- `auth.json` was still there after the failed prompt. The adapter did not log out on 401.

**`session/load` with no model call.** In sandbox 3, a session from the fake-key run loaded in 0.65 s. History replayed as `session_info_update` (title) and `user_message_chunk` before the response, which matches Claude. `session/list` returned that session with its title.

**The mode is not restored on load.** The session had run in `agent-full-access`, but the load response said `"currentModeId":"agent"`. With `INITIAL_AGENT_MODE=agent-full-access` in the adapter's env, both `session/new` and `session/load` report `"currentModeId":"agent-full-access"`.

**The adapter does not exit when stdin closes.** In sandbox 2, a stray `codex-acp --help` started the server, with stdin on `/dev/null`. It ran for 126 s until it was killed, together with its `codex app-server` child. The driver must kill the process group itself.

**Codex's own sandbox works on Render.** As `runner`, `codex sandbox -- touch /workspace/inside.txt` failed with `Read-only file system`, which means bubblewrap is enforcing the sandbox. Codex logs `could not find bubblewrap on PATH ... will use the bundled bubblewrap` at every start. The `workspace-write` mode is therefore a real option if full access is ever unwanted.

## 4. Which env vars and files select auth, and injecting a key without stdin

From the adapter source (`authenticateWithApiKey`, `readApiKeyFromEnv`, `startAcpServer`) and the README, all checked live:

| Input | Effect |
|---|---|
| `CODEX_API_KEY` | API key for `methodId: "api-key"`. Wins over `OPENAI_API_KEY` |
| `OPENAI_API_KEY` | fallback |
| `authenticate { methodId: "api-key", _meta: { "api-key": { apiKey } } }` | key passed in the ACP call itself. It takes precedence over the env vars |
| `DEFAULT_AUTH_REQUEST` (JSON) | the adapter runs this `authenticate` itself when `session/new` or `session/load` finds no login. `{"methodId":"api-key"}` + `CODEX_API_KEY` works with no `authenticate` call from the driver |
| `$CODEX_HOME/auth.json` (default `~/.codex`) | the stored login. Read at start |
| `CODEX_HOME` | the config, auth, sessions and log root. **Don't put it under `/tmp`**: Codex warns `Refusing to create helper binaries under temporary dir "/tmp"` |
| `NO_BROWSER` | hides `chat-gpt` |
| `CODEX_CONFIG` (JSON) | merged into the **session** config. App-server startup settings, such as plugin sync, ignore it (section 9). Use `$CODEX_HOME/config.toml` for those |
| `MODEL_PROVIDER` | provider id for new sessions |
| `APP_SERVER_LOGS` | directory for the adapter's log. **It logs `DEFAULT_AUTH_REQUEST` verbatim at startup**, so never put a key in that JSON while this is set |

**`authenticate` with no key in env:**

```
{"id":2,"error":{"code":-32603,"message":"Internal error: CODEX_API_KEY or OPENAI_API_KEY is not set","data":{"envVars":["CODEX_API_KEY","OPENAI_API_KEY"]}}}
```

**`codex login --with-api-key` with no stdin** (exec has stdin on `/dev/null`):

```
0.0s ERR Reading API key from stdin...
0.0s ERR No API key provided via stdin.
exit=1
```

It reads stdin only. A pipe (`printf … | codex login --with-api-key`) works.

**Writing `auth.json` directly works**, so stdin is never needed. The file the CLI writes for an API key is:

```
-rw------- 1 root root 70 auth.json
{
  "auth_mode": "apikey",
  "OPENAI_API_KEY": "<the key>"
}
```

A hand-written file with the same content, owned by `runner` with mode 0600, gave `auth/status_update ... "OpenAI API key"` and a working `session/new` (section 3). `codex login status` printed `API key configured - not-a-re***-0000`.

**The env path also writes the key to disk.** After `CODEX_API_KEY` + `DEFAULT_AUTH_REQUEST`, `$CODEX_HOME/auth.json` existed (70 bytes, mode 0600). The adapter's login runs Codex's `account/login/start { type: "apiKey" }`, which persists the key. Either way the key ends up in `CODEX_HOME`, so that directory must be wiped or scanned like `/factory/creds`.

**`gateway` leaves nothing on disk.** No `auth.json` was written.

## 5. Model selection

From `session/options` (no credential) and the `session/new` response (fake key):

- **Config option `model`** (category `model`, current `gpt-6.2-sol`): `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`.
- **Config option `reasoning_effort`** (category `thought_level`, current `low`): `low`, `medium`, `high`, `xhigh`, `max`, `ultra` ("automatic task delegation").
- Other config options: `fast-mode` (`off`/`on`, "1.5x speed, increased usage"), `mode`, which mirrors the modes, and `collaboration_mode` (`default`/`plan`).
- `session/new` also returns the legacy `models` block: 62 entries of `<model>[<effort>]`, current `gpt-6.2-sol[low]`.

The list is the binary's bundled catalog, which is the same with no credential and offline. The online refresh (`GET https://chatgpt.com/backend-api/codex/models?client_version=0.172.0`, seen in Codex's log, 401 with the fake key) can change it per account. **Which models an account may actually use NEEDS CREDENTIAL.**

Ways to pick the model per session:

1. `session/set_config_option { configId: "model", value }`, plus `reasoning_effort`. This is the ACP way, and the same shape as Claude's.
2. `CODEX_CONFIG='{"model":"…","model_reasoning_effort":"…"}'` in the adapter's env. From the README; not run.
3. `model = "…"` in `$CODEX_HOME/config.toml`, or `codex -c model=…` for the CLI. The adapter has no `-c` passthrough except for hooks.

The default effort is `low`. A coding job should set `medium` or higher on purpose.

## 6. Usage reporting

From source (`createUsageUpdate`, `buildPromptUsage`, `buildQuotaMeta`):

- **`usage_update`** has `used` (the last request's `totalTokens`) and `size` (model context window). **There is no `cost` field.** The schema allows one, but the adapter never sets it.
- The **`PromptResponse.usage`** of each prompt is `{ totalTokens, inputTokens (excluding cached), cachedReadTokens, cachedWriteTokens, outputTokens, thoughtTokens }`.
- The prompt response's **`_meta.quota`** is `{ token_count, model_usage: [{ model, token_count }] }`, the same keys Claude uses. Per-turn cost must be computed by the factory from tokens and a price table. Desk research said the same.
- Rate limits (`account/rateLimits/updated`) are tracked in session state. They are a ChatGPT-plan concept.

No live values were seen, because no turn completed. **NEEDS CREDENTIAL**: whether a cancelled turn reports its tokens (Claude's doesn't, in `usage`), and the exact numbers.

## 7. Device login with no stdin and no PTY

**`codex login --device-auth`**, through `ts.sh` (`timeout 65 … </dev/null`, each line stamped with elapsed time, no TTY), in sandbox 3 (`allow-all`, root):

```
   0.4s OUT Welcome to Codex [v\e[90m0.172.0\e[0m]
   0.4s OUT \e[90mOpenAI's command-line coding agent\e[0m
   0.4s OUT Follow these steps to sign in with ChatGPT using device code authorization:
   0.4s OUT 1. Open this link in your browser and sign in to your account
   0.4s OUT    \e[94mhttps://auth.openai.com/codex/device\e[0m
   0.4s OUT 2. Enter this one-time code \e[90m(expires in 15 minutes)\e[0m
   0.4s OUT    \e[94mBRQI-SC2DB\e[0m
   0.4s OUT \e[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\e[0m
exit=124
elapsed 65.006608189s; tty: not a tty
```

- The URL and code go to **stdout**, with **ANSI colour codes even with no TTY**. Strip them before matching.
- The code looks like `[A-Z0-9]{4}-[A-Z0-9]{5}`.
- After printing, the process **printed nothing more and stayed alive** until `timeout` killed it at 65 s (exit 124, from the TERM). `$CODEX_HOME/log/codex-login.log` holds one line: `starting device code login flow`.
- The proxy saw 2 CONNECTs to `auth.openai.com`, one for the code and one for the poll. The poll reuses a keep-alive connection, so CONNECT counts can't measure the poll rate.
- The same run in sandbox 4 (allow-list `auth.openai.com`, `api.openai.com`, `registry.npmjs.org`) printed the code at 0.8 s.
- Under `deny-all`: `5.1s ERR Error logging in: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)`, exit 1.

**Expiry.** A second run was left in sandbox 3 under `timeout 1100` (code `BRSI-9NLPL`, never approved), to see what happens when the 15-minute code expires. It exits by itself, cleanly:

```
   0.6s OUT    BRSI-9NLPL
 900.7s ERR Error logging in: device auth timed out after 15 minutes
exit=1
elapsed 900.727670801s; tty: not a tty
```

So `connectLogin` can hold one exec for up to 15 minutes and treat exit 0 as approved. It treats exit 1 with `device auth timed out` as expired.

**The ACP path.** This is the same login, driven through the adapter. The client advertises `elicitation: { url: {} }` and calls `authenticate { methodId: "chat-gpt-device-code" }`. The adapter sends the code back as a request:

```
{"ms":815,"dir":"in","method":"elicitation/create","id":0,"params":{"mode":"url","requestId":2,
  "url":"https://auth.openai.com/codex/device","message":"Sign in to ChatGPT and enter this code: BRSP-GB1W3",
  "elicitationId":"918ebf4f-e29e-4ece-96b0-23b29e294f8a"}}
```

- Answer `{ action: "decline" }`, and `authenticate` fails with `-32000 "Authentication required: Sign-in did not complete"`.
- Answer `{ action: "accept" }`, and `authenticate` **stays pending**. It was still open at the 70 s probe timeout, with no error, waiting for the user to approve.
- On success the adapter sends `elicitation/complete` and resolves `authenticate` with `{}`. That comes from source and **NEEDS CREDENTIAL** to see.
- The code lives only inside `message`, so it must be parsed from text. The URL is a separate field.
- Under `deny-all`: `{"code":-32603,"message":"Internal error","data":{"details":"failed to request device code: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)"}}` after 5 s.

**API-key login with no stdin.** Covered in section 4. `--with-api-key` needs stdin, but the env var, `DEFAULT_AUTH_REQUEST`, the `_meta.api-key.apiKey` field, and a hand-written `auth.json` all work without it.

## 8. Where the credential lands, and refresh

- **API key:** `$CODEX_HOME/auth.json`, mode 0600, `{"auth_mode":"apikey","OPENAI_API_KEY":…}`. Shown live in section 4. It doesn't refresh.
- **ChatGPT login:** also `$CODEX_HOME/auth.json`. The store is chosen by `cli_auth_credentials_store`, which the binary documents as `cli_auth_credentials_store = "file"`. Set it explicitly in `config.toml` so a keyring is never tried.
  - Inferred from strings in the binary (`struct AuthDotJson with 8 elements`, `last_refresh`, `refresh_token`, `https://auth.openai.com/oauth/token`, `…/oauth/revoke`): the file holds OAuth tokens and a `last_refresh` timestamp, and Codex refreshes through `auth.openai.com/oauth/token` and writes the file back.
  - `hasWorkingChatGptLogin()` in the adapter calls `account/read { refreshToken: true }` before every ChatGPT `authenticate`, so a stale file refreshes on use.
  - **NEEDS CREDENTIAL:** the exact token fields, the refresh interval, and whether a refreshed token invalidates the old copy.
- **Gateway:** nothing is written (section 4).

**Design consequence.** The architecture's plan for Codex holds: upload `auth.json` at job start, and download and re-seal it at `finishJob`. The ACP device-code path is an alternative to running `codex login --device-auth` in `connectLogin`. Either way, the result is the same `auth.json`.

## 9. Egress

**Method.** In sandbox 3, every step ran with `HTTPS_PROXY` set to the logging CONNECT proxy. The allow-lists in sandboxes 4 and 5 then confirmed the result without the proxy. Under an allow-list, a blocked host fails at once (`ECONNRESET` at the proxy, "Connection failed" in Codex). There is no timeout, unlike `deny-all`, where DNS fails and each model refresh waits 5 s.

| Step | Hosts seen | Needed? |
|---|---|---|
| install | `registry.npmjs.org` | yes (sandbox 4) |
| `initialize`, `session/options` | none | n/a |
| `codex login --device-auth` / ACP device code | `auth.openai.com` | yes (sandbox 4). Approval and the token exchange: **NEEDS CREDENTIAL** |
| `session/new` (API key) | `chatgpt.com` (`GET /backend-api/codex/models`) | not needed, but without it `session/new` takes 9.4 s instead of about 1 s (section 3) |
| | `api.openai.com` (`wss://…/v1/responses` startup prewarm) | yes |
| | `github.com`, `api.github.com`, `files.openai.com` | no. This is the curated plugin sync (`codex_core_plugins::startup_sync`: `git ls-remote https://github.com/openai/plugins.git`, then `https://api.github.com/repos/openai/plugins`, then an export archive). It fails fast and logs WARN |
| `session/prompt` (API key) | `api.openai.com`, WebSocket first, then HTTPS `POST /v1/responses` | yes. wss through the allow-list worked (the 401 came back over `wss://api.openai.com/v1/responses` in sandbox 4) |
| `session/prompt` (`gateway`) | only the gateway (`POST <baseUrl>/responses`, plain HTTP SSE, no WebSocket) | the gateway host only. No `chatgpt.com` and no `api.openai.com` were contacted |
| ChatGPT-login turns | `chatgpt.com/backend-api/codex` (responses), `auth.openai.com/oauth/token` (refresh) | inferred from the binary. **NEEDS CREDENTIAL** |

**Turning off what isn't needed.** `$CODEX_HOME/config.toml` with:

```toml
[features]
plugins = false

[analytics]
enabled = false
```

This stopped the GitHub and `files.openai.com` calls in sandbox 5. With only `chatgpt.com` and `api.openai.com` reachable, `session/new` took 1.06 s. The same settings passed through `CODEX_CONFIG` did **not** stop the sync, because that sync runs at app-server start, before any session config.

**Telemetry.** Codex logs `No OTEL exporter enabled in settings` at start. The binary contains `https://ab.chatgpt.com/otlp/v1/metrics` and `analytics-events`, but neither was dialled in API-key mode during about 30 s sessions. They may fire only with a ChatGPT login (**NEEDS CREDENTIAL**). `[analytics] enabled = false` loads without error. Whether it governs `ab.chatgpt.com` is unverified, so `ab.chatgpt.com` stays off the allow-list either way.

**`remote_control`.** The app-server starts a "remote control websocket loop" to `https://chatgpt.com/backend-api/`. It stays idle ("remote control requires ChatGPT authentication; API key auth is not supported"), and `codex features list` shows `remote_control removed false`. No traffic was seen.

**Minimal allow-lists.**

| Connect type | Runtime hosts |
|---|---|
| API key | `api.openai.com`, `chatgpt.com` |
| ChatGPT subscription (`auth.json`) | `chatgpt.com`, `auth.openai.com` (refresh). `api.openai.com` only if the account also falls back to it: **NEEDS CREDENTIAL** |
| Gateway (factory model proxy) | the factory's public host only |
| Login sandbox (`connectLogin`) | `auth.openai.com` |
| Base image build | `registry.npmjs.org` |

---

## Effect on the design

- **Launch command and env for the driver.** A `CODEX` profile next to `CLAUDE` in `packages/driver/src/bin/claude.ts`:

  ```ts
  { harness: "codex", command: ["codex-acp"],
    env: { CODEX_HOME: "/factory/creds/codex", NO_BROWSER: "1", INITIAL_AGENT_MODE: "agent-full-access" },
    modeAfterNew: "agent-full-access", user: "runner", cancelGraceMs: 30_000 }
  ```

  - `CODEX_HOME` is a directory the runner owns, outside `/tmp`, holding `config.toml` (`[features] plugins = false`, `[analytics] enabled = false`, `cli_auth_credentials_store = "file"`) and, for a subscription, the user's `auth.json`.
  - For an API key, add `CODEX_API_KEY` and `DEFAULT_AUTH_REQUEST={"methodId":"api-key"}`, or write `auth.json` directly. Never set `APP_SERVER_LOGS` with a key in the env.
  - Keep `modeAfterNew` as a belt-and-braces `set_mode`. `INITIAL_AGENT_MODE` is the part that also survives `session/load`, which `set_mode` alone does not.
- **Base image.**
  - Pin `@agentclientprotocol/codex-acp` 2.12.1 in `base.sh`'s manifest and lockfile, and link `codex-acp` (and `codex`, for `connectLogin`) into `/usr/local/bin`. `npm ci --ignore-scripts` works as-is.
  - Budget 447 MB more image.
  - Never run `codex` as root during the build without a throwaway `CODEX_HOME`, and remove `/root/.codex` before the snapshot (the `installation_id` leak).
- **authMethods for the Connect card.**
  1. **API key** (`api-key`), for a pasted key.
  2. **ChatGPT device code** (`chat-gpt-device-code`), for a subscription. It needs the user to enable device-code login in ChatGPT's security settings, per spike 01.
  3. Optionally **Custom gateway** (`gateway`), which is not user-facing (next bullet).

  Hide `chat-gpt` with `NO_BROWSER=1`. `connectLogin` can run `codex login --device-auth` and match the URL and code on stdout after stripping ANSI codes. It can also run the adapter and handle `elicitation/create`, which gives the URL as a field. The CLI path is simpler, because the driver advertises no elicitation today.
- **The model proxy fits Codex directly.** `authenticate { methodId: "gateway", _meta: { gateway: { baseUrl, headers: { Authorization: "Bearer <turn token>" }, providerName } } }` sends every model call to `POST <baseUrl>/responses` with those headers, over plain HTTP SSE (no WebSocket). No `api.openai.com`, `chatgpt.com` or `auth.json` is involved.
  - This is the same shape as `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` for Claude. An OpenAI API key can stay on the web service, behind `/api/llm/openai/v1/responses`.
  - The client must advertise `clientCapabilities.auth._meta.gateway: true` in `initialize`.
  - Recorded request: 61 KB body, `model`, `stream: true`, `input` with tools, plus `x-codex-*`, `session-id`, `thread-id` and `originator` headers. A proxy allow-list needs these.
  - A ChatGPT subscription can't use the gateway. It stays on `auth.json` with direct egress.
- **Egress per job.**
  - API key: `api.openai.com`, `chatgpt.com`.
  - Subscription: `chatgpt.com`, `auth.openai.com`.
  - Gateway: the factory host only.
  - Plus the existing `registry.npmjs.org`, `github.com` and `codeload.github.com` for the repo.
  - Leave `github.com` plugin sync off with `config.toml`, not with an allow-list gap.
- **What differs from Claude, and doesn't break the plan.**
  1. No USD cost: the factory prices tokens itself.
  2. The mode is not restored by `session/load`: `INITIAL_AGENT_MODE` covers it.
  3. A bad or expired credential surfaces as `-32000 auth_required` on `session/new` or `session/prompt`. The driver should map it to a "reconnect your account" failure, not retry it.
  4. Without `chatgpt.com`, `session/new` stalls 9 to 15 s.
  5. `codex-acp` ignores stdin EOF, so the driver must kill it.
  6. The default reasoning effort is `low`.
  7. MCP tools load at `session/new` and run as the session user, as with Claude.
- **Still open: needs a credential, deferred to the live turn.** One real turn with each auth type. It should show:
  - `report_stage` through MCP
  - cancel latency
  - `usage_update` and `_meta.quota` values
  - whether cancelled turns carry tokens
  - the ChatGPT `auth.json` shape and refresh write-back
  - whether a ChatGPT login also dials `api.openai.com` or `ab.chatgpt.com`
