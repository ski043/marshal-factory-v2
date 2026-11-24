# Spike 02: Live Render runs (S1 to S5)

Date: 2026-11-23, 23:35 to about 00:00 UTC. Account: "Jan's workspace" (`tea-dc1jdi9ksfps7392tav0`), region oregon, plan `1c-2g`. SDK `@renderinc/sdk` 1.10.0, `@agentclientprotocol/sdk` 2.9.1 (protocol v1), `@agentclientprotocol/claude-agent-acp` 0.110.1. Client host: a laptop in Europe, so every API round trip crosses the Atlantic.

The scripts were throwaway instruments in a local scratch directory and are not part of the repo. Secrets were passed only through process env and the sandbox `env` at create. The saved logs were checked for `sk-ant` (0 hits).

| Spike | Verdict |
|---|---|
| S1 reattach | **CONFIRMED** |
| S2 snapshots | **CONFIRMED** (restore takes about 1.4 s, and a restore can override the policy) |
| S3 Claude over ACP + egress | **CONFIRMED**, with two corrections to the desk research |
| S4 Workflows + Bun | **CONFIRMED** (rerun 2026-11-24 after Render got repo access) |
| S5 wss under allow-list | **CONFIRMED** (wss passes when the host is listed and fails when it isn't) |

---

## S1 (R1): Long exec, client abort, reattach by byte offset

**Question.** Does "the log file is the truth and exec is only a viewer" hold? Does the command survive a client abort? Can a reattach from the byte offset lose or repeat lines? Does the sandbox stay awake past `idleTimeoutSeconds` while the orphaned command runs?

**What ran.** `s1.ts` (harness, with a port of Render's `LineRelay` and its `tail -c +N -f --pid` follow) and `s1-emit.mjs` (one ASCII-escaped JSON line per second, 540 lines, each with `seq` and `grüße ✓` escaped to `ü…`). The command ran as `node emit.mjs 540 | tee -p /factory/run.jsonl`, which is Render's runner pattern. Sandbox `sbx-18p4gdc2crku7bikc738990cg`, `idleTimeoutSeconds: 300`.

Timeline (seconds since start):

```
   1s seg1 start: held exec of emitter, will abort at 60s
  61s seg1 ended: threw AbortError  lines 60 lastSeq 59 offset 4060
  68s probe A pid=684 alive=yes bytes=4468 lines=66   status running
  79s probe B pid=684 alive=yes bytes=5216 lines=77   status running
  79s seg2 reattach from offset 4060
 119s seg2 ended: threw AbortError  lines 57 firstSeq 60 lastSeq 116 offset 7970
 119s .. 562s  no execs, sandbox status polled every 20 s: "running" every time (23 polls)
 582s seg3: final reattach from offset 7970
 702s seg3 ended  lines 423 firstSeq 117 lastSeq 539
 TOTAL received 540 expected 540 dups 0 gaps []
 file bytes 37580 relay offset 37580 all ascii true
 file lines 540 max inter-line ms 1011 lines with >2s gap []
 unicode roundtrip line0 msg: grüße ✓ line 0
```

**Observations.**

- `AbortSignal` on the exec iterator rejects with `AbortError` and does **not** stop the remote command. Two fresh execs 7 s and 18 s after the abort showed the same pid alive and the file growing at 1 line/s.
- Both reattaches started exactly at the next sequence number (60 after 59, 117 after 116). Across 3 segments the client got 540 of 540 lines, with 0 duplicates and 0 gaps. The relay's byte offset equalled the file size exactly (37580), so byte offsets on ASCII-escaped lines are exact.
- From 119 s to 540 s, no client was attached and no exec or file transfer ran. That is 421 s, more than the 300 s idle timeout. The sandbox reported `running` on every poll. The largest gap between two lines in the file is 1011 ms, so the process was never frozen.
- `tee -p` kept writing the file after the exec's stdout reader went away, so the pipeline did not die from SIGPIPE.
- One footgun in the follow command. `pgrep -f emit.mjs` also matches the `bash -c` that runs the follow command, because that command line contains the string. After the emitter exited, the follow got `--pid` of its own shell and never returned. Seg3 only ended at my 120 s abort, and its data was still complete. Render's version avoids this by reading a pid file, and ours must too.

**Control run (detached process, no held exec).** `s1-control.ts` started `setsid nohup node emit.mjs 480 &` in an exec that returned at once. It then polled status for 440 s with no execs, and finally read the file to look for gaps.

```
   1s control: detached emitter, exec returned 0 started
   1s .. 428s status running (22 polls, no execs)
 463s after resume exec: 461 lines | uptime 1228 s
 551s bg lines 480 gaps >2s []
```

**This control is invalid.** A later `ps` showed that seg3's follow exec was still alive during the whole control run, as an orphaned `tail -f --pid=<its own shell>` left behind by the `pgrep` footgun above. So an orphaned exec was in progress the entire time, and the run says nothing about detached processes. I killed it before the controls below. Two incidents during the controls: one `download` took 88 s, and one exec failed with `ECONNRESET` on `…sandbox.onrender.com/runs/stream`. The exec after it worked at once (`s1-control2-attempt1.log`).

**Control 2: nothing running, polling `get()` every 30 s** (`s1-control2.ts`, after `ps` showed only `sandboxserver`):

```
   1s control2: nothing running. loadavg 0.00
   1s .. 274s status running (10 polls, get ~285 ms each)
 304s status suspending
```

The sandbox suspended about 300 s after the last exec, which matches `idleTimeoutSeconds: 300`. So `get()` polls don't count as activity, and the polling in S1 and the controls doesn't distort them.

**Control 3: detached process, no exec** (`s1-control.ts` rerun on a clean sandbox):

```
   1s control: detached emitter (setsid nohup ... &), exec returned 0 started   (ps beforehand: no node/tail)
   2s .. 306s status running (16 polls, no execs)
 326s status suspended
 327s after resume exec: 314 lines | uptime 2200 s (no reboot)
 328s bg lines 315 gaps >2s [[312, 12911 ms]]
```

The detached process did **not** keep the sandbox awake. It suspended between 306 s and 326 s, which matches the 300 s idle timeout. The process was frozen for 12.9 s (the gap after `seq` 312) and then simply **continued after the resuming exec**. Uptime kept counting, so suspension preserves process memory and does not reboot. The docs line "background processes don't keep a sandbox awake" is confirmed.

Together with the main run, the controls isolate the variable. With an orphaned exec in progress the sandbox stayed awake for 421 s. With only a detached process, or with nothing, it suspended at about 300 s. `get()` polling has no effect.

**Answer: CONFIRMED.** The log file is the truth. Exec is a disposable viewer that can be dropped and reattached by byte offset with no gap and no duplicate. An orphaned exec, meaning a command whose client has gone, keeps the sandbox awake past its idle timeout. A detached process does not. n = 1 for each condition, with polling at 20 to 30 s, so the suspension time is known only to within about 20 s.

**Design consequences for architecture.md.**

- §5.2 step 4 and §6.2 hold as written. Keep the ASCII-escaped JSONL rule, which is what makes byte offset equal character offset. Write it into the driver contract.
- The follow command must take the pid from `driver.pid`, never from `pgrep -f`, and must exit when `exit.json` appears.
- §1 table: both rows are now measured. "A command keeps running when the exec client disconnects": yes, and it keeps the sandbox awake. "Background processes don't keep a sandbox awake": yes, and a suspended process resumes intact on the next exec. So the driver must run in the foreground of the held exec (§5.2), as designed. If a Workflow task crashes, the orphaned exec keeps the turn alive until the retry reattaches.
- Bonus: suspension freezes processes and does not kill them. A turn that is accidentally detached is paused, not lost. Don't rely on this, though, because the agent's API connections will time out while it's frozen.
- The exec transport is occasionally flaky. Over roughly 100 exec and transfer calls (an estimate; I did not count them), I saw one `ECONNRESET` on `/runs/stream` and one 88 s `download`. Treat `ECONNRESET` on exec as retryable in the client, alongside the template's 429/503. The follow loop already tolerates it.

---

## S2 (R2): Filesystem snapshot capture and restore

**Question.** Is restore fast enough for "first event ≤ 30 s"? Can a restore override the source's network policy?

**What ran.** `s2-prep.ts` built the source sandbox `sbx-18p4gdc2csobncjis73ciom9g` under an allow-list of `registry.npmjs.org, github.com, codeload.github.com, objects.githubusercontent.com, deb.debian.org`. In it: Node 24.22.1 and git 2.39.5 (both preinstalled on the base image, so nothing was installed), `npm i -g @agentclientprotocol/claude-agent-acp` (0.110.1, 13.4 s), the ACP SDK, the MCP SDK and zod in `/factory/acp`, and a clone of `octocat/Hello-World`. Then `s2-restore.ts` ran 5 times.

**Capture.**

```
snapshot create returned 353 ms snp-dc2cstj5lo3g009g81v0 creating
snapshot available after 8162 ms  sizeBytes 380952222  kind filesystem
  requestedAt 23:38:30.718  capturedAt 23:38:30.944
source status after snapshot: running
```

The capture itself finished 0.23 s after the request (`capturedAt`). The remaining 7.9 s until `available` is presumably the upload of 381 MB. The status poll interval was 500 ms, which bounds the precision. The source kept running during and after the capture. n = 1.

**Restore (n = 5, create call to the first completed exec).**

| Run | Policy | create() returned | first exec done | uptime at first exec |
|---|---|---|---|---|
| r1 | inherited | 538 ms | 1401 ms | 0.72 s |
| r2 | inherited | 476 ms | 1396 ms | 0.76 s |
| r3 | inherited | 490 ms | 1392 ms | 0.76 s |
| r4 | inherited | 539 ms | 1418 ms | 0.74 s |
| r5 | override + env | 420 ms | 1585 ms | 1.02 s |

The first-exec time had min 1392 ms, median 1401 ms and max 1585 ms. Every first exec succeeded on its first try, so there was no 404 or not-ready retry. Each one read the cloned README and found `claude-agent-acp`.

**What bounds the number.** Warm exec RTT on an already running sandbox was 555 to 850 ms (n = 10, `s5.ts`), measured from this laptop in Europe. So about 0.5 s is the create call and about 0.9 s is one exec round trip, and both are mostly transatlantic latency. The sandbox had been up for only 0.7 s at the first command. From a Workflow task in oregon, both round trips should be much shorter, but I did not measure that (guess).

**Policy override.** The snapshot does not carry a policy that a restore is stuck with:

```
r4 (inherited) effective policy = source list (npm, github x3, deb.debian.org)
  github.com: 200   api.anthropic.com: 000   deb.debian.org: 200   example.com: 000
r5 (override)  effective policy = api.anthropic.com, npm, github x3, ws.postman-echo.com
  github.com: 200   api.anthropic.com: 404   deb.debian.org: 000   example.com: 000
```

`deb.debian.org` is in the source's list and not in the override. It worked on r4 and failed on r5. `api.anthropic.com` is the other way round (404 is the API answering `/`). A blocked host fails fast with `curl: (35) Recv failure: Connection reset by peer` for HTTPS, or `(56)` for plain HTTP. DNS still resolves blocked hosts.

**Answer: CONFIRMED.** A restore reaches its first command in about 1.4 s from a distant client. That is about 20 times faster than the 30 s budget, which leaves the budget to the harness start (S3: about 0.5 s initialize plus 1.5 to 2.5 s `session/new`). `networkPolicy` and `env` passed at restore replace the source's values, and `get()` reports the effective policy.

**Design consequences for architecture.md.**

- §1 and §12 R2: N = 1.4 s (median of 5, measured from Europe; the bound is API RTT, not restore). Snapshot capture for a 381 MB filesystem: about 8 s to available. The source keeps running.
- `ensureSandbox` can build one snapshot per repo under a builder policy and restore it under the job policy. This is the template's `builderEgress` and `taskEgress` split, and it is now proven live.
- Node 24 and git ship in the base image, so the base image or snapshot doesn't need to install Node.

---

## S3 (R3 + R8): Claude Code over ACP in an allow-list sandbox

**Question.** Does ACP give us stage reports via MCP, steering via cancel plus prompt, resume via `session/load`, and cost? Which egress hosts does it need?

**What ran.** Inside r5 (`sbx-18p4gdc2ctbflk1mc739j4mp0`), with policy `api.anthropic.com, registry.npmjs.org, github.com, codeload.github.com, objects.githubusercontent.com` plus `ws.postman-echo.com` for S5:

- `s3-client.mjs` is the ACP v1 client, built on `client().connectWith(ndJsonStream(...))`. It spawns `claude-agent-acp` and auto-answers `request_permission` with `allow_once`.
- `s3-mcp.mjs` is a stdio MCP server with one tool, `report_stage(stage, summary)`, which appends to `/factory/stages.jsonl`.
- `s3.ts` uploads both files and runs them. Model: `ANTHROPIC_MODEL=haiku`, which resolved to `claude-haiku-5-5`.

The full event log is `s3-acp-events.jsonl`. The per-run logs are `s3-A.log`, `s3-B.log`, `s3-C.log` and `s3-D.log`.

| Run | User / env | Mode | Result |
|---|---|---|---|
| A | root, no `IS_SANDBOX` | default `auto`; `set_mode bypassPermissions` → **error** `Invalid params: Mode bypassPermissions is not available in this session` | p1 `end_turn` 5.5 s, 0 permission requests |
| B | root, `IS_SANDBOX=1` | `set_mode bypassPermissions` → ok | p1 `end_turn` 2.9 s, 0 permission requests; p2 cancelled |
| C | new process, `session/load` of B's id | `bypassPermissions` restored from the transcript | load 1.3 s; p3 `end_turn` 1.1 s |
| D | root, no `IS_SANDBOX` | `set_mode default` | p1 `end_turn` 3.1 s, **2** permission requests (Bash and `factory: report_stage`), both answered |

**MCP stage report.** It worked in A, B and D. The tool showed up as tool call `factory: report_stage`, and `/factory/stages.jsonl` got one line per run:

```
{"stage":"implementing","summary":"Created /workspace/repo/hello.txt containing \"hi\"."}
```

`hello.txt` contained `hi`. The agent loaded the MCP tool through a `ToolSearch` call first, which is deferred tool loading, so expect one extra tool call per session.

**`session/update` kinds seen.** `available_commands_update`, `config_option_update`, `usage_update`, `tool_call`, `tool_call_update`, `session_info_update` (title), `agent_message_chunk`, and `user_message_chunk` (on replay only). Neither `plan` nor `agent_thought_chunk` appeared on these tiny prompts.

**Cancel.** p2 asked for a 1500-word essay. `session/cancel` was sent 3003 ms after the prompt, and the prompt resolved 57 ms later with `stopReason: "cancelled"`. No `essay.md` was written. The cancelled `PromptResponse.usage` reports 0 tokens, but `_meta.quota.model_usage` shows the 19k tokens that were really used, and the cumulative `cost` still went up.

**Resume.** I SIGKILLed the agent, spawned a new process, then ran `initialize` and `session/load`. The load replayed history as notifications before its response: 3 `user_message_chunk` (p1, p2, and `[Request interrupted by user]`), 3 `tool_call`, 3 `tool_call_update` and 1 `agent_message_chunk`. The load response restored `currentModeId: bypassPermissions`. p3 ("What file did you create earlier?") answered: *"I created `/workspace/repo/hello.txt`, which contained the single line `hi`."* Transcripts live at `~/.claude/projects/<cwd>/<sessionId>.jsonl`.

**Usage and cost.** Every `usage_update` carries `used` and `size` (context window, 1,000,000), plus `_meta._claude/model`. The last update of a turn adds `cost: {amount, currency: "USD"}`. The `PromptResponse` carries `usage` (input, output, cachedRead, cachedWrite, total) and `_meta.quota.model_usage` per model. **`cost.amount` is cumulative per session, and it survives `session/load`:** B p1 0.000918, B after cancel 0.001216, C after load 0.001438. The driver must store the last value and diff against it.

**Root and IS_SANDBOX.** The adapter source (`dist/permissions/modes.js`) has `ALLOW_BYPASS = !IS_ROOT || !!process.env.IS_SANDBOX`. As root without `IS_SANDBOX`, `bypassPermissions` is left out of `availableModes`, and `set_mode` to it fails loudly. Run A shows this. It does not silently degrade, which corrects spike 01. The default mode in this version is `auto` ("Claude handles permission decisions"). Under `auto` and `bypassPermissions`, no permission request arrived for a Bash write or an MCP call. Under `default`, both arrived and the client's answer was honored.

**Egress.** All 4 runs worked with `api.anthropic.com` as the only model host, and **no host was added**. The npm and GitHub hosts were needed only to build the snapshot. The claude binary ships as the npm package `@anthropic-ai/claude-agent-sdk-linux-x64`, so the install needs only `registry.npmjs.org`. stderr showed no connection errors. If the CLI tried telemetry hosts, they were blocked without breaking anything (inferred: I did not capture its connection attempts).

**Spend.** 5 prompts (A p1, B p1, B p2 cancelled, C p3, D p1), Haiku. Total reported cost was about $0.0040: A 0.00163 + B 0.00122 + C 0.00022 incremental + D 0.00092.

**Answer: CONFIRMED.** Stage reports via MCP, steering via cancel plus a new prompt, resume via `session/load` with replay, and USD cost all work in a sandbox restored under an allow-list. The only runtime egress needed is `api.anthropic.com`.

**Design consequences for architecture.md.**

- §6.3 quirks for Claude Code: replace "Set `IS_SANDBOX=1` or `bypassPermissions` silently degrades under root" with "Under root, `bypassPermissions` is only offered with `IS_SANDBOX=1`, and `set_mode` errors otherwise. The default mode is `auto`." Set `IS_SANDBOX=1` in the driver's env and call `set_mode bypassPermissions` after `session/new`. Keep the driver's own `request_permission` answering, because `default` mode does ask (D).
- §6.3 "drain the replayed history": confirmed. Replay arrives as `session/update` before the `session/load` response, so "drain" means: ignore updates until the load response resolves. Don't re-log those as new events.
- §5.2 step 5 `usage → turn.usage`: per turn, the cost is `cost.amount` at the end minus the value at the start. The tokens on a cancelled turn must come from `_meta.quota.model_usage`, not from `usage`.
- §5.3 steer: `session/cancel` stops a turn in under 0.1 s, and the session takes the next prompt (C used the session after a cancel). This is "cancel, wait for stop, prompt" as designed.
- R8: the harness egress for Claude is `api.anthropic.com`. The builder egress adds `registry.npmjs.org` and the GitHub hosts.
- Expect a `ToolSearch` call before the first use of an MCP tool, and keep the `report-mcp` tool descriptions clear, because the agent finds tools by searching.

---

## S4 (R5 + R6): Workflow service under Bun

**Question.** Does a Workflow service start with `bun`? Does an idempotency key dedupe? Does `cancelTaskRun` work? Can a task start another task?

**What ran.** The throwaway branch `spike/workflows` on `github.com/ski043/marshal-factory-v2` holds only `spike/package.json` and `spike/index.ts`, with tasks `ping`, `sleepy` and `spawner`. `s4-api.ts create` called `POST /v1/workflows` with `runtime: node`, `rootDir: spike`, `buildCommand: bun install`, `runCommand: bun index.ts`, region oregon, `autoDeployTrigger: off`, and `RENDER_API_KEY` as an env var.

The first attempt (2026-11-23) returned `404 not found: repository … (your connected Git account may not have access)`. After the user installed Render's GitHub App with access to the repo, the same call returned 201. The rerun was on 2026-11-24 between 09:26 and 09:28 UTC.

**Raw observation.**

```
09:26:04  POST /workflows                 201  wfl-dc2lgb68bjmc7382lrrg
09:26:20  POST /workflowversions          201  wfv-dc2lgf6c6qcc73fd5r90  (autoDeploy off, so the build is triggered by hand)
09:26:25  version status building
09:26:41  version status registering
09:26:43  tasks registered: ping, sleepy, spawner
09:26:47  version status ready

ping("hello")                           completed  {"runtime":"bun 1.4.5","x":"hello"}
ping x2, same idempotencyKey            both return trn-09t4gdc2lgs2qnrhg00f9rjsg, input ["idem-1"] (the second input is ignored)
sleepy(300), DELETE /task-runs/{id}     204; status canceled, completedAt 17 s after start (the run was asked for 300 s)
spawner("spike-workflows")              completed  {"parent":"trn-…jg","child":"trn-…t0"}
  child ping                            completed  {"runtime":"bun 1.4.5","x":"from-inside-trn-…jg"}
  child parentTaskRunId ""              rootTaskRunId = its own id
```

**Answers.**
- (a) Bun as the start command: **CONFIRMED.** `bun index.ts` boots the SDK, registers the tasks and runs them. `Bun.version` inside a task is 1.4.5, which is Render's current default (not 1.1.0 as the desk research assumed).
- (b) Idempotency key: **CONFIRMED.** A repeated start with the same key returns the first run, and its input is ignored.
- (c) Cancel: **CONFIRMED.** `DELETE /task-runs/{id}` returns 204, and the run moves to `canceled` within seconds.
- (d) Task-in-task `startTask`: **CONFIRMED.** `new Render().workflows.startTask` works from inside a task with `RENDER_API_KEY` in env. The child is its own root run (`parentTaskRunId` is empty), so it isn't cancelled with its starter. That is the fire-and-forget behavior the turn loop needs.

**Design consequence.** The Workflow service starts with Bun from TypeScript source, so §10 drops the build-to-JS `node` fallback. Pin `BUN_VERSION` to the version we test with. A child started with `startTask` doesn't inherit cancellation, so cancelling a job must cancel its active turn run by id (the outbox already records it). Onboarding needs a "grant Render's GitHub App access to the factory repo" step, because the API's only signal is a 404 that names the repo.

---

## S5 (R8): WebSocket through the allow-list

**What ran.** `s5.ts` used Node 24's global `WebSocket` to open `wss://ws.postman-echo.com/raw`, send `hi-spike` and wait for the echo, in two sandboxes:

```
r4 (ws.postman-echo.com NOT listed)  wss exit 2  error: error        (failed in ~0.7 s)
r5 (ws.postman-echo.com listed)      wss exit 0  open 420ms  echo: hi-spike
```

Extra probes on r5: `http://github.com` (listed host, plain HTTP) gave `000` (blocked). `https://api.github.com` (not listed, but a subdomain of a listed host) gave `000`. Matching is exact host, and the protocol is HTTPS only.

**Answer: CONFIRMED.** A WebSocket upgrade over TLS on 443 passes the HTTPS allow-list when its host is listed, and is reset when it isn't. Plain `ws://` and `http://` are blocked even for listed hosts.

**Design consequence.** §11 option B (the driver dials out over `wss://` to the web service) works. Add the web service's hostname to the allow-list, and use `wss://`, never `ws://`.

---

## S6 (step 5): The turn task on the deployed Workflow service

**Questions.** Does Render retry a task attempt whose process was `SIGKILL`ed? What happens to a run cancelled with `DELETE /task-runs/{id}`, and to a running attempt when the Workflow service deploys? In each case, does the turn still end with every driver line stored exactly once?

**What ran.** Branch `phase-1-turn` at `9653581` (on `phase-1-driver` at `2bc08d3`) for checks 1 to 4, deployed to `factory-web` and `factory-workflows` on 2026-11-24. Each check started `smokeTurn` through `POST /v1/task-runs`, watched the `runTurn` run with `GET /v1/task-runs/{id}`, and ended with `auditTurn(turn, { terminate: true })`. The audit downloads `events.jsonl` from the sandbox and checks that the file's seqs 1..N equal the stream's versions 1..N line for line (type and payload), that each key `turn:<id>#<seq>` appears once, that the attempt holds one `turn.ended` and one `pr.dispatched`, that every `stage.reported` has one `job.stage_changed`, that the `jobs` and `turns` projections match, and that `ps -u runner` in the sandbox is empty. The model was Haiku. The script is `scratchpad/live.py` in the session (not committed). Times are UTC from the run records and the Workflow service's logs.

**Raw observation.**

```
check 1, normal turn          runTurn trn-09t4gdc2rfba1vrg000993qlg  1 attempt  16:13:33.5 → 16:13:53.7 (20.2 s)
  audit pass   29 lines in file and stream, reports 6 investigating, 11 implementing, 20 verifying → 3 job.stage_changed
               one turn.ended done, one pr.dispatched, jobs.stage verifying, ps -u runner empty, cost $0.0038

check 2, self-SIGKILL         runTurn trn-09t4gdc2rflaqnrhg00f9rtpg  crashAt ingest-after-commit@seq20
  16:14:18.1  step follow, head 0
  16:14:27.8  crashAt: SIGKILL after committing lines 20..20
  16:14:32.1  attempt 1 failed "Task exited with non-zero exit code"; attempt 2 starts 16:14:32.1 (retries 1)
  16:14:37.9  attempt 2: step follow, head 20
  16:14:38.5  step end_turn, head 25; then dispatch_pr; run completed 16:14:38.9
  audit pass   25 lines, one turn.ended, one pr.dispatched, ps -u runner empty, cost $0.0030
  (the same check on 79a7688, before the driver rebase: kill 16:01:58.8 after lines 19..21, attempt 2 at 16:02:01.8,
   follow from head 21 at 16:02:07.7, audit pass, 29 lines)

check 3, cancelled run        runTurn trn-09t4gdc2rg6es1gv0008j8drg  (a turn with a 60 s foreground command)
  16:15:25.3  step follow, head 0
  ~16:15:53   DELETE /task-runs/{id} → status canceled, completedAt 16:15:52.9, retries 0, no further attempt
  16:15:56.1  reviveTurn → { dispatched: 2 }, runTurn trn-09t4gdc2rgfa1vrg000993qpg
  16:15:58.4  generation 2: step follow, head 8
  16:16:39.2  step end_turn, head 25; run completed 16:16:39.6
  audit pass   25 lines, facts turn.dispatched ×2, turn.started ×1, turn.ended ×1, pr.dispatched ×1, ps -u runner empty

check 4, deploy mid-turn      runTurn trn-09t4gdc2rjlito53g00fdtatg  (a 3-minute foreground command)
  16:22:46.7  attempt 1 starts
  16:23:10    POST /workflowversions → wfv-dc2rjrjncjis73dq9uu0 (same commit)
  16:23:55    version ready; the run stays running on attempt 1
  16:26:04.8  run completed on attempt 1, retries 0, 2 min 9 s after the new version was ready
  audit pass   29 lines, one turn.ended, one pr.dispatched, ps -u runner empty
  (a shorter turn, trn-09t4gdc2rii21vrg000993qr0, ran through a deploy the same way: version ready 16:21:33, run completed 16:21:42.5)
```

**Answers.**
- (a) A `SIGKILL`ed attempt: **Render retries it.** The failed attempt was recorded 3 to 4.3 s after the kill, and the next attempt started at once, not after the configured `waitDurationMs` of 5 s. The new process logged its first step 5.8 s later, so the turn resumed about 10 s after the kill, from the stream head the killed attempt had committed. Two runs, both retried.
- (b) A cancelled run: **canceled within a second, never retried.** The detached driver kept writing while no task ran. `reviveTurn` dispatched generation 2, which followed from head 8 and finished the turn.
- (c) A deploy during a running attempt: **the attempt keeps running on its old code to the end.** No kill, no retry, no new attempt. Observed for 2 min 9 s after the new version was ready, in one run. Whether Render ever drains or kills an old-version attempt (for example near its 4 h timeout) is not measured.
- (d) In all four checks the audit passed: every driver line was stored exactly once, with one `turn.ended`, one `pr.dispatched`, and one stage move per report.
- (e) `ps -u runner` was empty in every audited sandbox. The audit ran 1 to 2 minutes after `driver.finished`, so this shows no agent process outlived the turn, not the state at the instant `driver.finished` was written. No turn in these checks ended by a driver stop or a driver crash; the killed and cancelled processes were Workflow tasks, and their drivers finished normally.

**Design consequence.** Liveness after a crash comes from Render's own retry, and correctness never depended on it. A cancelled run needs `reviveTurn`, which the job page's Resume button calls in step 6. A deploy does not interrupt a turn, so one long run per turn stays (the hops alternative is not needed). A turn that started before a deploy finishes on the old code.

**Reruns on the final build.** After review fixes, check 2 ran again on `27d4d91` (killed after the batch holding seq 20, attempt 2 started 16:47:06.7, audit pass, 26 lines) and check 1 on `875caa4` (audit pass, 26 lines).

**Cost.** 10 turns in all: the four checks, check 4's second run, the first round of checks 1 and 2 on `79a7688`, one turn whose cancel never reached Render because of a script bug (it ran to `done` and passed its audit), and the two reruns. 10 job sandboxes, 16.4 sandbox-minutes, including the minutes between a turn's end and its audit. Anthropic: 10 Haiku turns, $0.0313 as reported by the adapter. Every sandbox was terminated by its audit, and a list of non-terminated sandboxes afterwards was empty.

---

## Resources and cleanup

All created resources are in `resources.json`: 7 sandboxes (of the 8 allowed; at most 3 alive at once), 1 snapshot, 0 images, and 1 workflow service from the S4 rerun. That service (`wfl-dc2lgb68bjmc7382lrrg`) was deleted right after the rerun (DELETE 204), and a list then returned no workflows. The branch `spike/workflows` can now be deleted with `git push origin --delete spike/workflows`.

Verification after cleanup (00:12:46 UTC), via `get` per recorded id plus `list` calls:

```
sandbox sbx-18p4gdc2crku7bikc738990cg terminated terminatedAt 2026-11-24T00:12:46Z
sandbox sbx-18p4gdc2csobncjis73ciom9g terminated terminatedAt 2026-11-23T23:38:39Z
sandbox sbx-18p4gdc2ct6utlv9c73fnu030 terminated terminatedAt 2026-11-23T23:39:08Z
sandbox sbx-18p4gdc2ct7flk1mc739j450g terminated terminatedAt 2026-11-23T23:39:10Z
sandbox sbx-18p4gdc2ct7u8bjmc73f9nsvg terminated terminatedAt 2026-11-23T23:39:12Z
sandbox sbx-18p4gdc2ctacs728c73a749c0 terminated terminatedAt 2026-11-23T23:39:50Z
sandbox sbx-18p4gdc2ctbflk1mc739j4mp0 terminated terminatedAt 2026-11-23T23:48:57Z
non-terminated sandboxes in workspace: []
snapshots in group sbg-dc2crkm7bikc73899050: []
images in group: []
workflows: null
```

**Cost.** Sandbox time on `1c-2g` was about 48 sandbox-minutes. The S1 sandbox accounts for 37 of them (including about 6 suspended), r5 for 9.5, and the source, r1 to r3 and r4 for under 2 together. Anthropic: 5 prompts on Haiku, about $0.004 as reported by the adapter.
