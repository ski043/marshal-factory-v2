# The Phase 3 contract: from a held job back to the pipeline (synthesis)

One line: **a human action is a fact with a job attempt and an actor, and takeover is a filter on whom a step is for.** Phase 3 adds no second loop and no second store. Retry, take over, hand back, dismiss and a command are intents that `recordIntent` writes and `nextJobStep` reads. `loadJobProgress` folds only the current attempt's facts. While a driver holds a job, `nextJobStep` returns no step the factory takes for itself. The inbox and the activity log are pure functions of facts that already exist. The browser reads a sandbox through a three-verb `Lens` that uploads nothing.

Grounded in `main` at `5c44d3e` (after P2-17), read in the code and not from the Phase 2 text:

- `packages/core/src/{stages,controls,job-steps,board,effects,sweep,prompts,turns,dispatch,llm,branch}.ts`
- `packages/db/src/{jobs,intents,job-progress,projections,requests,store,sweep,board,deliveries,effects,dispatch,pr,streams,schema}.ts`, `packages/events/src/{factory,define}.ts`
- `packages/driver/src/host.ts`, `packages/driver/src/bin/{main,changes,secrets}.ts`, `packages/sandbox/src/{api,client,render}.ts`, `packages/github/src/{app,comments}.ts`
- `apps/workflows/src/job/{perform,effects}.ts`, `apps/workflows/src/turn/{run-turn,ensure-sandbox}.ts`, `apps/workflows/src/pr/open-pr.ts`, `apps/workflows/src/services.ts`
- `apps/web/src/{owner,services,auth}.ts`, `apps/web/src/live/{timeline,use-board-feed}.ts`, `tests/lint-boundary.test.ts`, `render.yaml`
- `prd.md` (repo root) §4.1, §5.4, §5.5, §6.1, §6.6, §6.7, §9.5, `docs/architecture.md` §5.5 and §6.2, `docs/phase-2-contract.md`
- the Phase 3 grounding (`attempts-retry.md`, `controls-reactor-auth.md`, `sandbox-surface.md`, `v1-phase3.md`, gathered 2026-11-29), and the architect arena: three runners, one cross-judge, and the synthesis brief.

Every claim about the code or an outside system is marked **PROVEN** (read in the code at `5c44d3e`, or quoted from docs) or **ASSUMED** (inferred or remembered). The facts and the PR that settles each assumption are tabled in Proven versus assumed.

---

## Problem

Phase 2 carries a job from a PR to a merge or a stop. Phase 3 lets a human hold a job and give it back. The owner must be able to take over and hand back, find the jobs that need a human, retry a failed job, look inside a sandbox, run one command in it, and see who did what. The guarantee does not change: any task can die at any instant, and its successor converges.

These constraints make the shape non-obvious:

- **The human layer is job-shaped, and the data model is attempt-shaped.** Streams, turn ids, sandbox names, branch names and merge ids all carry the attempt. The stop key does not. It is `control-stop:<job>`, "one stop per job, ever" (`packages/db/src/intents.ts:79`). `loadJobProgress` reads the stop and every steer from the whole job stream (`packages/db/src/job-progress.ts:112`, `:254`). The `attempt.started` projection resets only `attempt`, `rounds`, `decision` and `merging` (`packages/db/src/projections.ts:81`). A retry of a stopped job would therefore be settled `failed` by `decideStop` before its first turn, and Stop on attempt 2 would answer ok and write nothing (`intents.ts:87-88`).
- **Nothing can start attempt 2.** `claimJob` hard-codes attempt 1 (`packages/db/src/jobs.ts:47`), and `failed` has one exit, to `merged` (`packages/core/src/stages.ts:51`). `attempt.started` has an empty strict payload (`packages/events/src/factory.ts:36`) and no entry in `OWNERS` (`packages/db/src/store.ts:79-87`), so any code may append it. `merge.approved` has no entry either.
- **The sweeper deletes what the PRD promises.** `sandboxOwners` labels every earlier attempt's sandbox `current: false` (`packages/db/src/sweep.ts:18`), and `sweepDecision` sweeps it after 10 minutes (`packages/core/src/sweep.ts:27`). `decideRelease` keeps only a `turn_failed` job's sandbox and releases a stopped or closed job's sandbox at once (`packages/core/src/job-steps.ts:255`). "The failed attempt's sandbox is kept for three days" is false in both places.
- **A late fact from attempt 1 can overwrite attempt 2.** The `pr.opened` projection writes `jobs.pr_*` by job id, whatever attempt stream the event came from (`projections.ts:94`). An `openPr` run that settles after a retry puts attempt 1's PR on the job row.
- **Takeover must stop some deciders and not others.** The factory moves a job on its own from the loop turns, the first turn, the automatic merge and the status comments. It must keep doing the rest: liveness revival, PR settlement, the stop ladder, release, and every step a human asked for. A check of the driver inside each decider is a convention that the author of the next automatic step forgets.
- **A done turn opens its PR without the reactor.** `runTurn` dispatches `openPr` itself when a turn ends `done` (`apps/workflows/src/turn/run-turn.ts:21-23`). The reactor's `dispatch_pr` step is only the backstop (`packages/db/src/dispatch.ts:44`). A takeover rule that says "no PR opens while held" would need a gate in `runTurn` too. This contract does not add one.
- **Every push to GitHub is bound to a turn.** `openPr` takes a `turn_id`, and a turn's PR settles once (`apps/workflows/src/pr/open-pr.ts:9-14`, `:35-36`, key `pr-opened:<turn_id>` at `packages/db/src/pr.ts:196`). Edits that a human's command leaves in the working tree reach the PR only through the next turn.
- **There is one human, and `by` is a free string.** `enforceOwner` deletes every other session (`apps/web/src/auth.ts:54`). Every intent's `by` is the GitHub login (`intents.ts:107`). Members are Phase 7. The driver and every `by` must be an id that a member drops into without a change of meaning.
- **Web can reach every sandbox and has never touched one.** `RENDER_API_KEY` is on `factory-web` (`render.yaml:39`) and `@factory/sandbox` is a web dependency (`apps/web/package.json:15`). Nothing prevents a raw `SandboxClient` in a route. Everything a sandbox returns is attacker-controlled bytes: ANSI sequences, bidi overrides, and secrets the agent wrote into a file.
- **The existing read recipe writes into the agent's repository.** `collectChanges` points `GIT_OBJECT_DIRECTORY` at the workspace's `.git/objects` and runs `git add -A` (`packages/driver/src/bin/changes.ts:70`, `:124`). Each read would add loose objects to the agent's object store.
- **Phase 2's rules stay.** No table holds derived facts (Phase 2 rejected `inbox_items`, `outbox` and `webhook_deliveries`). `db:rebuild` recreates every projection from the log. `moveStage`, `recordTurnFact`, `recordJobFact`, `recordIntent`, `requestTurn` and `appendTurnLines` stay single writers. Every task is idempotent under kill, retry and deploy.

---

## Usage (caller's view)

### README for the next contributor

> A **human action** is a fact that `recordIntent` writes through `submitIntent`. The fact carries the job attempt it concerns and an `ActorId` (`user:<users.id>`). A stored fact with no attempt is an attempt-1 fact, because nothing could start attempt 2 before Phase 3. `loadJobProgress` folds only the current attempt's facts, and every projection of an attempt-shaped `jobs` column writes only when the event's attempt is the job's current one.
>
> **Takeover is a filter.** `nextJobStep` asks `originOf(step)` about every step a decider returns. The answer is `factory` (the pipeline decided the step for itself), `human` (a recorded human request is carried out) or `world` (observing, liveness, finishing work that exists, settling, release). While a driver holds the job, a `factory` step becomes `wait(on: "driver")`. `originOf` is exhaustive over step kinds, turn causes and effect ops, so a new one does not compile until it answers. No decider reads the driver.
>
> **One function says what a person may do.** `jobActions(state, me)` returns, for every action, either the offer or the reason it is refused. The page renders it, and `recordIntent` checks it again under the `jobs` row lock. A disabled control and a refused intent show the same reason.
>
> **The inbox and the activity log are not stored.** `inboxItemOf(card, now)` is a pure function of a board card. `activityOf(events)` folds the facts that have an `ACTIVITY` row.
>
> **Web reads a sandbox through `Lens` and uploads nothing.** `Lens` has three typed reads: `diff`, `tree` and `file`. A command is an intent. The `runCommand` Workflow task runs it at most once.
>
> To add a human action, add an `Intent` variant, its `recordIntent` branch (row lock, `jobActions` check, keyed insert, `wakeJob`), its `ACTIVITY` row and its `ATTEMPT_SCOPE` row. If the reactor must act, add a decider row. The compiler asks `originOf` about the step.

### Call site 1: Retry job from an inbox row (`apps/web/src/jobs/actions.ts`)

```ts
"use server";
export async function retryJob(_previous: IntentState, form: FormData): Promise<IntentState> {
  const me = await requirePrincipal();                                   // Principal { id, actor, login, role }
  const input = RetryForm.parse(Object.fromEntries(form));               // { job, from: number, note: string, requestId: uuid }
  return submitIntent(db().db, await tasks(), me, input.job, {
    kind: "retry_job", from: AttemptNumber.parse(input.from), note: input.note.trim() || null, requestId: input.requestId,
  });
}
// `from` is the failed attempt the person saw. A stale tab gets `stale_attempt`. A double click or a second person gets `retry_open` and the first note.
```

The reactor does the rest from facts. It closes the failed attempt's PR with a "superseded" comment. It then records `attempt.started { retry }` and the move `failed → queued` in one transaction. `decideStart` requests the new attempt's first turn with a prompt composed from the failure and the note.

### Call site 2: take over and hand back (`apps/web/src/components/job/driver-bar.tsx`)

```tsx
export function DriverBar({ card, me }: { card: BoardCard; me: Principal }) {
  const can = jobActions(card.acts, me);                                 // the function recordIntent checks again
  if (card.driver === null) return <TakeOver job={card.id} offer={can.takeOver} />;   // disabled with can.takeOver.no as its reason
  return (
    <Banner tone={card.driver.by === me.actor ? "yours" : "theirs"}>
      Taken over by <Who actor={card.driver.by} />. The factory starts nothing on its own.
      <HandBack job={card.id} offer={can.handBack} commandsToPush={card.acts.commandsSinceTurn} />
    </Banner>
  );
}
```

`takeOver`, `handBack` and `controlJob` (steer, interrupt, stop) are each one `submitIntent` call with another `kind`. Taking over writes one fact, `driver.changed`. It touches no turn, no stage and no sandbox.

### Call site 3: the inbox (`apps/web/src/components/inbox/inbox-list.tsx`)

```tsx
"use client";
export function InboxList({ me }: { me: Principal }) {
  const { cards } = useBoard();                                          // the one board stream, from a provider in the dashboard layout
  const now = useNow(30_000);
  return inboxOf(cards, now).map((item) => <InboxRow key={item.key} item={item} can={jobActions(item.acts, me)} />);
}
// The nav badge is inboxOf(cards, now).length from the same provider. Dismiss writes attention.dismissed { item_key }.
```

### Call site 4: Diff and Files (`apps/web/src/app/api/jobs/[id]/lens/[kind]/route.ts`)

```ts
export async function GET(request: Request, { params }: Ctx): Promise<Response> {
  const me = await requirePrincipal();
  const { job, kind } = LensParams.parse(await params);
  const query = LensQuery.parse(Object.fromEntries(new URL(request.url).searchParams));   // { attempt?, rev?, path? }
  const slot = await lensSlotOf(db().db, job, query.attempt);                              // an attempts row, or null when it has no sandbox
  if (!can(me.role, "read_sandbox")) return json({ ok: false, refusal: "role" }, 403);
  if (!slot) return json({ ok: false, refusal: "no_sandbox" }, 404);
  return json(await readLens(lens(), kind, slot, query), 200, { "Cache-Control": "no-store" });   // LensResult: domain types, scrubbed and sanitized
}
```

### Call site 5: the Command box (`apps/web/src/components/job/command-box.tsx`)

```tsx
const [state, run] = useActionState(runCommand, idle);                    // submitIntent { kind: "run_command", text, requestId }
const command = commandOf(view);                                         // folded from the job feed: command.requested, started, output, ended
return <><form action={run}><Input name="text" disabled={can.runCommand !== true} /></form><Output lines={command.lines} state={command.state} /></>;
// Output is <pre> text children only. sanitizeDisplay and scrubText ran in the task, before the database saw a byte.
```

### Call site 6: the activity log (`apps/web/src/app/(dashboard)/activity/page.tsx`)

```ts
export default async function Page({ searchParams }: Props) {
  await requirePrincipal();
  const page = await listActivity(db().db, { before: cursorOf(await searchParams), limit: 50 });
  return <ActivityFeed entries={page.entries} actors={await resolveActors(db().db, page.actors)} next={page.next} />;
}
// The job page shows the same fold over readJobFeed(job). One definition, two filters.
```

---

## Shape

### Module map

```
packages/core/src/
  actors.ts        NEW  ActorId, parseActor, Role, Action, CAN, can, Principal
  controls.ts           stopKey(job, attempt)
  stages.ts             cause "retry"; failed → queued; retryMoveId
  retry.ts         NEW  RetryRecord, RetryBrief, retryRecordOf, briefOf, MAX_ATTEMPTS, NOTE_MAX
  takeover.ts      NEW  Driver, driverOf, Origin, originOf, CAUSE_ORIGIN, EFFECT_ORIGIN, FACT_ORIGIN, DRIVER_IDLE_MS
  inbox.ts         NEW  InboxKind, ItemKey, InboxItem, inboxItemOf, inboxOf, INBOX_ACTIONS, INBOX_FAILED_MAX_AGE_MS
  commands.ts      NEW  CommandId, CommandView, COMMAND_LIMITS, commandIdOf
  sanitize.ts      NEW  sanitizeDisplay, scrubText, WorkspacePath; TOKEN_FRAGMENT and SECRET_NAME move here
  board.ts              Attention + taken_over; ActionState, jobActions(state, me); BoardCard gains acts, driver
  job-steps.ts          JobProgress gains retry, driver, command, spend.jobUsd; DECIDERS table with held variants;
                        decideRetry, decideCommand, decideVerdict, decideHumanEffects; decideRelease keeps every failed attempt
  prompts.ts            AttemptBrief, composeStartPrompt; the retry block in every origin block; nudge and handback openers deleted
  effects.ts            Effect + close_pr; closeEffectId
  sweep.ts              an earlier attempt is kept until keepUntil
  turns.ts              TURN_KINDS loses nudge and handback
  dispatch.ts           TaskName + runCommand; RETRY.runCommand has no retry
packages/events/src/
  factory.ts            attempt.started.retry?, control.requested.attempt?, effect.started.job_attempt?;
                        NEW attempt.retry_requested, attempt.retry_refused, driver.changed, attention.dismissed,
                        command.requested, command.started, command.ended, command.output
  define.ts             StreamKind + "command"
  activity.ts      NEW  ACTIVITY, HUMAN_TYPES, activityOf
  registry.ts           the new specs; ATTEMPT_SCOPE
packages/db/src/
  attempts.ts      NEW  openAttempt: the only writer of attempt.started
  intents.ts            retry_job, take_over, hand_back, dismiss, run_command; Principal in, ActorId out; per-attempt stop key
  job-progress.ts       attempt filters; retry, driver and command folds; spend per attempt; facts attempt_opened, retry_refused, command_ended
  projections.ts        ATTEMPT_RESET, ofCurrentAttempt; jobs.driver*, jobs.dismissed_item, jobs.retry; attempts.keep_until;
                        jobs.driver_active_at from the driver's own steer, interrupt, answer and command facts;
                        base.refreshed updates attempts.base_sha
  commands.ts      NEW  recordCommandFact, appendCommandOutput
  activity.ts      NEW  listActivity, resolveActors
  requests.ts           requestTurn is busy while a command is open; a factory request is refused while held
  board.ts              the new columns; loadBoardRow(tx, job) for intent gates
  sweep.ts              owners carry keepUntil
  streams.ts            the command stream
  store.ts              OWNERS: attempt.started, merge.approved and every new fact
packages/github/src/
  close.ts         NEW  closePull: the only caller of PATCH /pulls/{n}
packages/driver/src/
  lens.ts          NEW  createLens(api, opts): Lens. Host side: sends the inspector inline, parses to domain types
  bin/lens.ts      NEW  the inspector: diff, tree, file (built as lens.mjs, no dependency but Node)
  bin/exec-command.ts NEW run one command as the agent uid, with a timeout
apps/workflows/src/
  job/perform.ts        attempt_opened, retry_refused, dispatch_command, end_lost_command
  job/effects.ts        EFFECTS.close_pr
  command/run-command.ts NEW the runCommand task
  ops/{spike-close,smoke-retry,smoke-takeover}.ts NEW
apps/web/src/
  principal.ts     NEW  requirePrincipal (wraps requireOwner today)
  services.ts           lens(): Lens
  lens/reads.ts    NEW  single flight, 2 s cache, 4 reads at a time
  jobs/actions.ts       retryJob, takeOver, handBack, dismissItem, runCommand
  app/(dashboard)/{inbox,activity}/page.tsx, components/{inbox,activity}/*
  components/job/{driver-bar,attempts,tabs,diff,files,command-box}.tsx
  app/api/jobs/[id]/lens/[kind]/route.ts
  live/timeline.ts      one view per attempt; command and driver folds
```

Each common question has one file that answers it:

- "Why did the factory not move this job?" `core/takeover.ts`, and the `driver.changed` fact on the timeline.
- "Why is this control disabled?" `jobActions` in `core/board.ts`.
- "What does a retry carry into attempt 2?" `core/retry.ts`, and `attempt.started` on the attempt stream.
- "Why is this in my inbox?" `core/inbox.ts`. "Who did this?" `events/activity.ts`.
- "What can the browser read from a sandbox?" `driver/src/lens.ts`.
- "Which attempt does this fact belong to?" `ATTEMPT_SCOPE` in `events/registry.ts`.

### 0. The attempt rule

**A fact about "the job right now" belongs to one attempt. A missing attempt is 1. A fold or a projection ignores every attempt but the current one.** Before Phase 3 nothing could start attempt 2, so a stored fact without an attempt is an attempt-1 fact. The default states history. No backfill runs, and `db:rebuild` gives the same rows.

```ts
// packages/events/src/factory.ts   (additive only: every stored row still parses)
export const controlRequested = defineEvent("job", "control.requested", 1, z.strictObject({ /* Phase 2 fields */ attempt: AttemptNumber.optional() }));
/** `attempt` on effect.started already means the effect's try number (factory.ts:309), so the job attempt gets its own name. */
export const effectStarted    = defineEvent("job", "effect.started",    1, z.strictObject({ /* Phase 2 fields */ job_attempt: AttemptNumber.optional() }));
export const attemptStarted   = defineEvent("attempt", "attempt.started", 1, z.strictObject({ retry: RetryRecord.optional() }));   // a stored {} still parses
export const attemptOf = (stamped: AttemptNumber | undefined): AttemptNumber => stamped ?? (1 as AttemptNumber);

// packages/core/src/controls.ts
/** Attempt 1 keeps Phase 2's key, so every stored stop still dedupes. Later attempts get a prefix, never a suffix:
 *  a job id may contain `#` (`github:acme/web#42`), so `control-stop:<job>#2` could name two jobs. */
export const stopKey = (job: JobId, attempt: AttemptNumber): string => (attempt === 1 ? `control-stop:${job}` : `control-stop-a${attempt}:${job}`);

// packages/events/src/registry.ts
/** How each job-stream fact names its attempt. A job-stream spec with no row fails registry.test.ts. */
export const ATTEMPT_SCOPE: Readonly<Record<JobStreamType, "payload" | "by_id" | "job">> = { /* one row per job-stream event type */ };
//   payload: the fact carries the attempt (control.requested, effect.started, pr.observed, merge.*, sandbox.released, driver.changed, ...)
//   by_id:   its id names a turn, a control, an effect or a merge of one attempt (answer.recorded, pr_retry.requested, control.delivered,
//            control.settled, effect.finished, effect.failed, watch.ended, revert.retry_requested)
//   job:     true for the whole job (job.claimed, job.stage_changed, job.stage_refused)
```

**The projections reset once and guard once.**

```ts
// packages/db/src/projections.ts
/** Every jobs column that describes the current attempt. The attempt.started case applies it. A test asserts that every
 *  jobs column is in ATTEMPT_RESET or in JOB_WIDE, so a new column fails until it picks one. */
export const ATTEMPT_RESET = {
  prNumber: null, prUrl: null, prHead: null, prState: null, checks: null, prHeadOwned: null, prMergeable: null, question: null,
  stopRequestedAt: null, rounds: NO_ROUNDS, decision: null, merging: null, driver: null, driverSince: null, driverActiveAt: null,
  dismissedItem: null, retry: null,
} as const satisfies Partial<typeof jobs.$inferInsert>;

/** The where clause of every write to an attempt-shaped jobs column. A late event from an earlier attempt matches no row,
 *  so these writes do not go through `updated()`, which treats zero rows as a job that was never claimed. */
export const ofCurrentAttempt = (job: JobId, attempt: AttemptNumber) => and(eq(jobs.id, job), eq(jobs.attempt, attempt));
```

**One writer opens an attempt.**

```ts
// packages/db/src/attempts.ts
/** The only writer of attempt.started (OWNERS). claimJob calls it for attempt 1 with retry null. recordJobFact(attempt_opened)
 *  calls it for attempt n + 1, fenced on the job stream version, in one transaction:
 *    attempt.started { retry } on attempt:<job>#<n+1>     key attempt-started:<job>#<n+1>
 *    moveStage(failed → queued, retry:<job>#<n+1>, branch of n + 1)
 *    wakeJob
 *  Returns the new attempt stream version, which is requestTurn's fence. */
export async function openAttempt(tx: Tx, job: JobId, attempt: AttemptNumber, retry: RetryRecord | null, source: string): Promise<{ version: number } | "already"> {
  throw new Error("not implemented");
}
```

Projections run inside the append's transaction (`store.ts:131`). The stage move therefore sees `jobs.attempt = n + 1`, and `decideStage`'s branch fence accepts the new attempt's branch (`stages.ts:86`).

**Where the rule applies.** Every row is a defect found by reading the line.

| Place | Today | Phase 3 |
|---|---|---|
| The stop key (`intents.ts:79`), and `recordControl` answering ok without a write (`:87-88`) | one stop per job, ever | `stopKey(job, attempt)`. One stop per attempt |
| `intents.stop` and `intents.controls` in the fold (`job-progress.ts:122-124`, `:254`) | the whole job stream | kept only when `attemptOf(payload.attempt)` is the current attempt |
| The effects map in the fold (`job-progress.ts:153-155`) | every attempt's effects. An open merge effect of attempt 1 blocks attempt 2's merge | kept only when `attemptOf(payload.job_attempt)` is the current attempt |
| `prRetries` and `answers` in the fold (`job-progress.ts:116-121`) | not filtered. Their ids hash the attempt, so they are inert | dropped unless their turn is one of the current attempt's turns. The rule is then explicit |
| `jobs.stop_requested_at`, `pr_*`, `pr_state`, `checks`, `pr_head_owned`, `pr_mergeable`, `question` | survive `attempt.started` (`projections.ts:81`) | `ATTEMPT_RESET` |
| The `pr.opened`, `pr.failed`, `turn.requested`, `pr.observed`, `merge.recorded`, `control.requested` and `effect.started` projections | write `jobs` by job id | `ofCurrentAttempt`. The attempt comes from the stream key or from the payload |
| Spend (`job-progress.ts:246`) | summed over every turn of the job against the $60 loop cap | `spend.usd` sums the current attempt. `spend.jobUsd` is the job total, shown and never checked |
| The branch formula | TypeScript in `branch.ts:2`, SQL in `deliveries.ts:16` | a test asserts they agree for attempts 1 to 5 |
| The webhook matcher (`deliveries.ts:15`) | the current attempt's `pr_*` | unchanged. `ATTEMPT_RESET` nulls them, so the closed old PR hints no job |
| `requestTurn`'s key `turn-requested:<job>#<attempt>:<cause>` | already per attempt | unchanged. Cause `start` is once per attempt |
| The timeline fold (`timeline.ts:270` and the `view.pr`, `view.controls`, `view.question` fields) | one view per job | `attempt.started` starts a new `AttemptView`. The page shows one divider per attempt |

Ids that hash the attempt (`turnIdOf`, `sandboxNameOf`) and `merges`, keyed `(job, attempt)`, are already right.

**Readers first.** P3-1 ships the changed strict schemas and every new event spec with no writer. A web or Workflow instance on the previous build then parses the new rows during a later deploy and does not show `feed.unreadable`.

### 1. Identity: `ActorId`, `Principal`, `Role`

`by` today is a GitHub login in a free string. A member needs a stable id, and a stored login must keep its meaning.

```ts
// packages/core/src/actors.ts
/** What new facts write in `by` and in `driver`. Stored Phase 2 facts hold a bare login, which parseActor reads as legacy.
 *  No stored fact changes meaning. `name` in the event catalog allows 100 characters, so the id fits. */
export const ActorId = z.string().regex(/^(user:[A-Za-z0-9_-]{1,64}|factory)$/).brand<"ActorId">();
export type ActorId = z.infer<typeof ActorId>;
export type ActorRef = { kind: "user"; id: string } | { kind: "factory" } | { kind: "legacy"; login: string };
export function parseActor(by: string): ActorRef { throw new Error("not implemented"); }

export const ROLES = ["owner", "member"] as const;      // a member cannot sign in until Phase 7. The type and the table are ready
export type Role = (typeof ROLES)[number];
export const ACTIONS = ["file", "answer", "steer", "interrupt", "stop", "take_over", "hand_back", "force_hand_back", "approve_merge",
  "retry_job", "retry_pr", "retry_revert", "dismiss", "run_command", "read_sandbox", "change_settings", "manage_members"] as const;
export type Action = (typeof ACTIONS)[number];
export const CAN: Readonly<Record<Role, ReadonlySet<Action>>> = {
  owner: new Set(ACTIONS),
  member: new Set(ACTIONS.filter((a) => a !== "change_settings" && a !== "manage_members" && a !== "force_hand_back")),   // PRD §6.7
};
export const can = (role: Role, action: Action): boolean => CAN[role].has(action);
export interface Principal { id: UserId; actor: ActorId; login: string; role: Role }
```

`requireOwner()` stays. The edge gate and the SSE re-check use it. `requirePrincipal()` wraps it and returns `{ id, actor: "user:" + id, login, role: "owner" }`. Phase 7 replaces its body, and no caller changes. The ESLint rule `factory/actions-require-owner` requires every server action to start with `await requireOwner()` (`tests/lint-boundary.test.ts`, "server actions check the owner first"). P3-4 extends the rule to accept `await requirePrincipal()`.

`submitIntent(db, tasks, me, job, intent)` takes the `Principal`, and intents lose their `by` field. The reactor's own stop for a closed PR passes the `factory` actor. Tests build a world with an owner and a member against `jobActions` and `recordIntent`. Nothing signs a member in.

### 2. Retry job: a new attempt on a fresh branch

**An intent, a reactor decision, one transaction.** Web records `attempt.retry_requested`. The reactor knows the PR, the sandbox and the effects, so it decides when the attempt may start. Web never starts an attempt, so no attempt starts beside a live effect.

```ts
// packages/events/src/factory.ts, job stream
/** Key retry-job:<job>#<from>:<request_id>. recordIntent admits one open request per failed attempt. */
export const attemptRetryRequested = defineEvent("job", "attempt.retry_requested", 1, z.strictObject({
  from: AttemptNumber, note: z.string().max(NOTE_MAX).nullable(), by: name, request_id: z.uuid(),
}));
/** The reactor could not make room for attempt n + 1. The request is spent, and the person may press Retry again.
 *  Key retry-refused:<job>#<from>:<request_id>. Written by recordJobFact. */
export const attemptRetryRefused = defineEvent("job", "attempt.retry_refused", 1, z.strictObject({
  from: AttemptNumber, request_id: z.uuid(), reason: z.enum(["pr_not_owned", "close_refused", "close_failed"]), detail: z.string().max(TITLE_MAX),
}));

// packages/core/src/retry.ts
export const NOTE_MAX = 4_000;
export const MAX_ATTEMPTS = 5;                         // operator decision 12: a guard against a runaway, not a budget

/** Everything attempt n + 1 needs to know about attempt n, written once into attempt.started, so no reader scans an old stream.
 *  Enums, numbers and the person's note only. Nothing in it came from the agent or from GitHub text. */
export const RetryRecord = z.strictObject({
  of: AttemptNumber, by: name, request_id: z.uuid(), note: z.string().max(NOTE_MAX).nullable(),
  failure: z.strictObject({ cause: z.enum(["turn_failed", "stop", "closed"]), outcome: TurnOutcome.nullable(), at: z.iso.datetime() }),
  pr: z.strictObject({ number: z.number().int().positive(), url: z.string().max(300), closedBy: z.enum(["factory", "human"]) }).nullable(),
  spendUsd: z.number().nonnegative(),
  keepSandboxUntil: z.iso.datetime(),                  // failure.at + keptSandboxMs. The sweeper's only input about an earlier attempt
});
export type RetryRecord = z.infer<typeof RetryRecord>;

export interface RetryBrief { n: AttemptNumber; of: AttemptNumber; note: string | null; failure: string; previousPr: { number: number; url: string } | null; previousBranch: string }
export function retryRecordOf(p: JobProgress, closedBy: "factory" | "human" | null, now: Date): RetryRecord { throw new Error("not implemented"); }
export function briefOf(record: RetryRecord, n: AttemptNumber, key: string): RetryBrief { throw new Error("not implemented"); }
```

**The intent.** `recordIntent` with `kind: "retry_job"` locks the `jobs` row and asks `jobActions`. It refuses a stage that is not `failed` (`not_failed`), a `from` that is not `jobs.attempt` (`stale_attempt`), attempt 5 (`too_many_attempts`), and a second request while one is open (`retry_open`, with the first note). The projection keeps the open request in `jobs.retry`. `attempt.retry_refused` and `ATTEMPT_RESET` clear it.

**The decider.** `decideRetry` runs after `decideSettle`, so a PR that a human merged meanwhile moves the job to `merged` first.

| # | State | Step |
|---|---|---|
| 1 | no open request, or the stage is not `failed` | `null`. A merged job's request is void |
| 2 | a turn has started, an `openPr` run is still alive (the check `waitForPrBeforeStop` makes today, `job-steps.ts:359-370`), an effect is in flight, or a command is open | `wait(on: "turn" \| "effect" \| "command")` |
| 3 | the attempt has a PR and this run has no current read of it | `null`. `decideSettle` reads it first. An unreadable PR waits its retry time |
| 4 | the read says `merged` | `null`. `decideSettle` records the human merge |
| 5 | the PR is `open` and its head is not in `ownedHeads` | `record { kind: "retry_refused", reason: "pr_not_owned" }` |
| 6 | the PR is `open`, the head is owned, and this request has no `close_pr` effect | `perform_effect close_pr { number, headSha, reason: "superseded" }` |
| 7 | the `close_pr` effect ended `refused`, `blocked` or `gave_up` | `record { kind: "retry_refused", reason: "close_refused" \| "close_failed", detail }` with GitHub's message |
| 8 | no PR, the read says `closed`, or the `close_pr` effect ended `closed` or `already_closed` | `record { kind: "attempt_opened", record }` |

Row 8 is `recordJobFact` calling `openAttempt`. The attempt, the move to `queued` and the wake commit together. The move cannot go through `requestTurn`'s optional move, which `no_slot` skips. A job left `failed` with attempt 2 and no turn is not counted by `waitingForSlot`, which looks only at `queued` jobs (`requests.ts:45-49`). After the commit, `decideStart` sees stage `queued`, attempt n + 1 and no turn, and requests turn 1 with cause `start`.

**The old attempt's PR is closed first, and attempt n + 1 never starts beside an open PR of attempt n.** `decideSettle` reads only the current attempt's PR. An old PR left open could be merged by a human under attempt 2, and no code would record it.

```ts
// packages/core/src/effects.ts
z.strictObject({ op: z.literal("close_pr"), id: EffectId, number: z.number().int().positive(), headSha: sha, reason: z.literal("superseded"), byAttempt: AttemptNumber }),
export const closeEffectId = (job: string, number: number, requestId: string) => `close-pr:${job}:${number}:${requestId}` as EffectId;
// result kinds: closed | already_closed | merged | refused | blocked

// packages/github/src/close.ts
/** The only caller of PATCH /pulls/{n}. Read first: a closed PR is already_closed, a merged PR is merged, and a head that is not
 *  the effect's headSha is refused. Then upsert the "superseded by attempt n + 1" comment by its marker (upsertComment), then PATCH
 *  state=closed. Uses the `comment` grant (pull_requests: write). */
export async function closePull(call: GrantCall, repo: RepoFullName, effect: EffectOf<"close_pr">, botLogin: string): Promise<EffectResultOf<"close_pr">> {
  throw new Error("not implemented");
}
```

The close is not pinned to a head the way the merge PUT is. `PATCH /pulls/{n}` takes no `sha` (ASSUMED from GitHub's REST reference). A push between the read and the PATCH closes a PR with one commit the factory did not see. Nothing is lost: a closed PR keeps its branch, and a human can reopen it.

**A refused close ends the request, not the job.** The job stays `failed`. The inbox item and the job page show GitHub's message and "Close PR #12 on GitHub, then press Retry again." The next press is a new request with a new effect id.

**The prompt.** `decideStart` passes `p.job.task` today (`job-steps.ts:295`), and every later prompt quotes the task through a module-private helper named `originOf` (`job-steps.ts:693`). P3-5 renames that helper to `turnOrigin`, because `originOf` becomes the takeover filter (§3.2).

```ts
// packages/core/src/prompts.ts
export interface AttemptBrief { n: AttemptNumber; branch: string; retry: RetryBrief | null }
/** Attempt 1: exactly the task, as claimJob writes it today. A test pins it byte for byte. Attempt n > 1: the task, then a framed block. */
export function composeStartPrompt(job: { task: string }, brief: AttemptBrief): string { throw new Error("not implemented"); }
// The block. The note goes through quote(), and the failure text is derived from enums:
//   This is attempt 2. Attempt 1 ended because <failure>. Its PR was #12 <url> (closed). Start fresh from main on branch
//   factory/<key>-a2. Do not reuse attempt 1's branch. Note from <who>, quoted.
// TurnOrigin gains `attempt: AttemptBrief`, so the answer, steer, CI-fix, conflict and review prompts carry it when a session could not load.
```

**Sandbox.** Each attempt has its own sandbox by name. `decideRelease` keeps every failed attempt's sandbox until `stageAt + keptSandboxMs` (3 days), whatever the cause, stops included. When attempt n + 1 starts, the projection writes `attempts.keep_until` on attempt n from `retry.keepSandboxUntil`. `sandboxOwners` returns it, and `sweepDecision` keeps an earlier attempt's sandbox until then and sweeps it after. The reactor loads one attempt, so it never releases another's.

**Spend and rounds.** Round caps (3, 3, 5) and the 15-turn limit already reset, because `loadJobProgress` loads one attempt's turns. The $60 loop cap becomes per attempt. The card and the job page show the job total beside it. Nothing checks the total: the PRD says spend is shown and never enforced, and the loop cap is a handover, not a stop.

**Idempotence.** A retry has two commits: the keyed, read-first `close_pr` effect and the `openAttempt` transaction. A kill between them finds the PR closed on the next run and goes to row 8. A kill inside row 8 commits nothing.

### 3. Takeover: one driver, a filter on whom a step is for

#### 3.1 The fact

```ts
// packages/events/src/factory.ts, job stream; key driver:<job>#<attempt>:<request_id>
export const driverChanged = defineEvent("job", "driver.changed", 1, z.strictObject({
  attempt: AttemptNumber, how: z.enum(["take_over", "hand_back", "force"]),
  driver: name.nullable(),                   // an ActorId, or null after a hand back
  previous: name.nullable(), note: z.string().max(MESSAGE_TEXT_MAX).nullable(), by: name, request_id: z.uuid(),
}));

// packages/core/src/takeover.ts
export interface Driver { by: ActorId; since: Date; lastActiveAt: Date }
export const DRIVER_IDLE_MS = 4 * 3_600_000;     // an inbox reminder, never an automatic hand back
/** The last driver.changed of this attempt. Null after a hand back, and null once the job is failed or merged: a driver never
 *  outlives the attempt's working stages. lastActiveAt is the latest of the driver's own steer, interrupt, answer or command, or `since`. */
export function driverOf(p: Pick<JobProgress, "job" | "driver">): Driver | null { throw new Error("not implemented"); }
```

`jobs.driver_active_at` is projected, not only set by `driver.changed`. `driver.changed` sets it to the fact's time (null after a hand back). A `control.requested` (steer or interrupt), `answer.recorded` or `command.requested` of the current attempt whose `by` equals `jobs.driver` moves it to that fact's time. So the live projection and `db:rebuild` agree with `driverOf(p).lastActiveAt`, and `held_idle` measures the driver's last action, not the take over.

`recordIntent` writes `driver.changed` under the `jobs` row lock. "One driver per job, visible to everyone" is a row-lock serialization and a projected column (`jobs.driver`), not a lease. A take over is refused in these states:

| State under the row lock | Answer |
|---|---|
| held by the same person | ok, with the standing hold |
| held by another person | `held_by`, unless an owner forces it. A forced change writes `how: "force"` |
| the stage is `merged` or `failed` | `terminal`. The watch and the revert protect main and need no driver. A failed job is retried, or inspected through its kept sandbox (§6.5) |
| the attempt has no turn | `not_started`. `decideControl` makes no turn for a steer when the attempt has none (`job-steps.ts:397-398`), so a driver could not move the job |
| `jobs.merging` is set | `merging`. A merge approval or a merge effect is open for the head |
| a stop is pending | `stopping` |

**A hold never coexists with an automatic merge that can land.** `merge.approved` sets `jobs.merging` (`projections.ts:121`). So does `effect.started` for a `merge_pr` (`:126`). The column clears when the effect finishes or gives up (`:136`), or when a decision is recorded at another head (`:114`). `effect.started` is fenced on the job stream version (`packages/db/src/effects.ts:19`), and `driver.changed` is appended to the same stream under the row lock. One of the two commits first. If the take over is first, the reactor's `effect.started` conflicts, reloads and finds the driver. If the effect is first, the take over reads `merging` and is refused. The one merge effect that can stay open beside a hold is for a head that has moved. The held variant of `decideEffects` does not perform it (§3.2), and its PUT is pinned to the old head, so it can only answer `head_moved`.

A merge effect's retries back off for about 16 minutes in total (`EFFECT_RETRY`, `packages/core/src/effects.ts:90`). The page says "A merge is in progress. Press Stop to cancel it, or take over when it has its result." No merge is cancelled for a hold. A cancelled merge would count as refused at its head (`refusedAt`, `job-steps.ts:473-482`), and the factory would hand that head over after the hand back.

No lease and no heartbeat exist. A lease that a browser refreshes, as architecture §5.5 first sketched, hands a job back when a laptop sleeps, which the person who took the job over did not ask for. The cost is a forgotten hold. The inbox shows it as `held_idle` after 4 hours (§4), and the factory never takes a job back on its own.

#### 3.2 The filter

```ts
// packages/core/src/takeover.ts
export type Origin = "factory" | "human" | "world";

type CauseClass = Exclude<TurnCause["kind"], "changes"> | `changes:${Extract<TurnCause, { kind: "changes" }>["from"]}`;
export const CAUSE_ORIGIN = {
  start: "factory", follow_up: "factory", ci_fix: "factory", conflict: "factory", "changes:review": "factory",
  answer: "human", steer: "human", "changes:owner": "human",
} as const satisfies Record<CauseClass, Origin>;

type EffectClass = Exclude<Effect["op"], "merge_pr"> | `merge_pr:${MergeTrigger}`;
export const EFFECT_ORIGIN = {
  "merge_pr:auto": "factory", pr_comment: "factory", revert_pr: "factory", merge_revert: "factory",
  "merge_pr:owner": "human", close_pr: "human",
} as const satisfies Record<EffectClass, Origin>;

export const FACT_ORIGIN = {
  attempt_opened: "human", retry_refused: "human", command_ended: "human",
  control_settled: "world", job_settled: "world", pr_observed: "world", human_merge: "world", merge_decided: "world", watch_ended: "world",
} as const satisfies Record<ReactorFact["kind"], Origin>;

/** Whom a step is for. A new JobStep kind, turn cause, effect op or reactor fact does not compile until it answers. */
export function originOf(step: JobStep): Origin {
  switch (step.kind) {
    case "request_turn":   return CAUSE_ORIGIN[causeClass(step.cause)];
    case "perform_effect": return EFFECT_ORIGIN[effectClass(step.effect)];
    case "record":         return FACT_ORIGIN[step.fact.kind];
    case "collect_evidence":                    // evidence is read only for a loop turn
      return "factory";
    case "deliver_control": case "dispatch_command": case "end_lost_command":
      return "human";
    // world: observing, liveness, finishing work that exists, settling, release. Holding these would strand a crashed turn,
    // leave a finished turn without its PR, or hide a merge a human made on GitHub.
    case "dispatch_turn": case "check_run": case "revive_turn": case "end_lost_turn": case "follow_turn": case "end_pending_turn":
    case "abandon_turn": case "cancel_run": case "dispatch_pr": case "revive_pr": case "observe_pr": case "observe_main":
    case "request_stop": case "cancel_effect": case "release": case "wait":
      return "world";
  }
}

// packages/core/src/job-steps.ts
export interface Decider { name: string; decide: Decide; /** Runs in place of `decide` while a driver holds the job. */ held?: Decide }

// nextJobStep: the only place the driver is read
const held = driverOf(p) !== null;
for (const d of DECIDERS) {
  const step = (held && d.held ? d.held : d.decide)(p, reads, now);
  if (!step) continue;
  if (step.kind === "wait") { waits.push(step); continue; }
  if (held && originOf(step) === "factory") { waits.push(wait(null, "driver")); continue; }
  if (step.kind === "request_turn" && commandOpen(p)) { waits.push(wait(soon(now), "command")); continue; }   // requestTurn would answer busy
  return step;
}
```

**`dispatch_pr` and `revive_pr` are `world`.** Opening the PR of a finished turn finishes work the driver asked for or let run. `runTurn` opens it without the reactor in any case (`run-turn.ts:21-23`).

**Two deciders mix origins, and each has a held variant.** A decider's first applicable row hides its later rows. `decidePr` returns a loop turn ahead of the decision record (`job-steps.ts:444-451`). `decideEffects` can return an open comment effect ahead of an owner's approved merge (`:501-529`). A silenced first row would hide the decision and the merge from the driver.

- `decidePr` is the composition `decideLoops(p, reads, now) ?? decideVerdict(p, reads, now)` behind its one guard. Its held variant is `decideVerdict`: the part after the loop line, which records the decision and returns the waits. The driver therefore sees a current decision and is offered Merge.
- The held variant of `decideEffects` is `decideHumanEffects`: an open or wanted `merge_pr` with `via: "owner"`, an open `close_pr`, and the stop's `cancel_effect`. It starts no automatic merge and no comment.

A job that is not held calls the Phase 2 functions unchanged. The filter stays as the guard for every other decider and for every step added later.

**The write is exact, as capacity is.** The filter decides from a load that a take over can follow. `effect.started` is fenced on the job stream, which `driver.changed` moves. A turn request is fenced on the attempt stream, which a take over does not move. So `requestTurn` gains one check: for a request whose origin is `factory`, it selects `jobs.driver` with `for update` and answers `conflict` when a driver is set. The take over locks the same row. A factory turn is therefore requested before the hold or not at all.

#### 3.3 What a hold does, by state

| State | What happens while held |
|---|---|
| A turn is pending or running at take over | It continues. The driver may steer or interrupt it. When it ends `done`, `runTurn` opens or updates the PR. Nothing follows on its own |
| A done turn whose PR dispatch was lost | The reactor's `dispatch_pr` backstop still runs |
| An `openPr` run is in flight | It finishes |
| The PR is open and CI is red, the PR conflicts, or a GitHub review asks for changes | `observe_pr` still runs. No loop turn starts. The round stays unspent (`hadRoundAt`), so hand back gives the head its round |
| The decision says `merge` and no effect has started | Nothing starts. The decision is recorded, and Merge is offered to the driver |
| The driver sends a message | With a live turn, it steers that turn. With none, `decideControl` requests a `steer` turn, or at `pr` a `changes { from: "owner" }` turn |
| The driver presses Merge | `approve_merge` is driver-only while held. Its `merge_pr` with `via: "owner"` runs |
| The job is `waiting` on a question | The driver answers it |
| Stop is pressed, by anyone | `decideStop` is first and `world`. The stop ends a live turn and fails the job. The hold ends with the job, and the sandbox is kept 3 days |
| The PR is closed or merged on GitHub | `decideSettle` is `world` and settles the job |
| A run dies | `decideTurnHealth` is `world`. The turn is revived, or ended as lost |

**Who may act while a job is held.** Steer, interrupt, answer, Retry PR, Merge and Run command are for the driver only. Another person gets `held_by` with the driver's name. Stop and Dismiss stay open to everyone with the role. Reading (the timeline, Diff, Files) is never limited.

#### 3.4 Hand back

`hand_back { note }` is for the driver. An owner may hand back another person's hold, which writes `how: "force"`. A hand back is refused while a command is open (`command_open`). The command ends within 120 s.

`driver.changed { driver: null }` wakes the job, and the filter lifts on the next load. No stage moves and no fact is rewritten. `decidePr` gives a head that went red while held its fix round, `decideStart` and the loops pick the job up from its current stage, and the automatic merge runs if the decision allows it.

**A note becomes a steer.** When the note is not empty, the same transaction also writes `control.requested { kind: "steer", text: note }` with key `control:<job>:<request_id>`. `decideControl` then does what it does for any steer. No `handback` turn kind exists. At stage `waiting` a note is refused `no_control`, as a steer is today. The dialog hides the note box and says the open question still needs an answer.

**Command edits are pushed by a turn, and an automatic merge waits for it.** A command can change the working tree, and `openPr` runs only for a turn (Problem). `ActionState.commandsSinceTurn` counts the commands that ended in this attempt after its latest turn was requested; it decides whether a hand back writes the steer. `ActionState.commandsUnpushed` counts the commands that ended in this attempt with no later turn whose PR has settled since: a turn requested after the command ended, whose `openPr` recorded `pr.opened`, `pr.updated` or `pr.failed`. Requesting a turn does not clear it. Only the push, or a settled empty diff, does. When the count is not zero and the stage is not `waiting`, a hand back always writes the steer. With an empty note its text is fixed: "The owner ran these commands in this checkout. Read `git status` and `git diff`, keep those changes, finish the task and call request_pr." The scrubbed command lines and their exit codes follow it. The dialog says "You ran 2 commands. Handing back starts a turn that pushes your changes." The steer turn ends `done`, and its `openPr` pushes the tree.

**At `waiting` the answer carries the edits.** A steer is refused `no_control` at `waiting`, so a hand back there writes no steer and never fails on one. The open question still needs an answer, and the answer turn is the next turn: `decideAnswer` appends the same fixed text and the scrubbed command lines to the answer prompt when `commandsSinceTurn` is not zero, and that turn's `openPr` pushes the tree. The dialog says "You ran 2 commands. The answer to the open question starts the turn that pushes them."

**No automatic merge while command edits are unpushed.** `wantedMerge` starts no automatic merge while `commandsUnpushed` is not zero or an owner steer of the attempt has no turn yet. The old head cannot merge while the edits wait for a turn, a slot, or the turn's own `openPr`, at any stage. This covers the `waiting` path, whose answer turn can report `pr` while the previous head is still open. The owner's own Merge is not affected.

#### 3.5 The gate is one pure function

```ts
// packages/core/src/board.ts
/** What jobActions needs. MergeOffer (board.ts:98) grows into it. listBoard, loadBoardRow and the job page's view each build one. */
export interface ActionState {
  stage: Stage; attempt: AttemptNumber; turns: number; live: boolean; stopRequested: boolean; question: boolean; retriablePr: boolean;
  prState: "open" | "closed" | "merged" | null; decision: Pick<DecisionRow, "headSha" | "blockers"> | null; merging: string | null;
  watch: Pick<WatchRow, "state" | "retried"> | null; driver: ActorId | null; retryOpen: boolean; item: ItemKey | null;
  commandOpen: boolean; commandsSinceTurn: number; commandsUnpushed: number; sandbox: "attached" | "kept" | "none";
}
export type ActionRefusal = "role" | "terminal" | "not_started" | "merging" | "stopping" | "held_by" | "not_driver" | "not_held" | "turn_live"
  | "command_open" | "no_sandbox" | "not_failed" | "stale_attempt" | "too_many_attempts" | "retry_open" | "not_offered" | "no_control" | "item_changed";
/** The reason a control is disabled and the refusal recordIntent returns. `by` names the driver for held_by. */
export interface No { no: ActionRefusal; by?: ActorId }
export interface JobActions {
  takeOver: true | "force" | No; handBack: true | "force" | No; steer: true | No; interrupt: true | No; stop: true | No; answer: true | No;
  merge: { headSha: string } | No; retryRevert: true | No; retryPr: true | No; retryJob: true | No; dismiss: ItemKey | No; runCommand: true | No;
}
/** The UI shows what this returns, and recordIntent refuses what it does not offer. */
export function jobActions(s: ActionState, me: Pick<Principal, "actor" | "role">): JobActions { throw new Error("not implemented"); }
```

`jobActions` takes a `MergeOffer` today and returns `merge` and `retryRevert` (`board.ts:98-110`). Its two callers are `recordApproval` (`intents.ts:132`) and the job page (`timeline.ts:121`). `BoardCard` omits `decision`, `merging`, `stopRequested` and `watch` (`board.ts:77`), so a card cannot feed the function as it is. The card gains `acts: ActionState`. `recordIntent` builds the same state from `loadBoardRow(tx, job)` under its row lock.

`runCommand` is offered in two cases: the person is the driver of a held job with no live turn, or the job is `failed` and its current attempt's sandbox is still kept. The second case needs no hold, because a failed job does not move.

#### 3.6 Board and attention

`Attention` gains `{ kind: "taken_over"; by: ActorId; idleSince: Date | null }`. It ranks after `stopping`, `closed` and `failed`, and before `question`, `handover` and `would_merge`, so a held job's card says who holds it. `BoardRow` gains `driver`, `driverActiveAt`, `dismissedItem`, `questionId`, `turnId` and the inputs of `ActionState`. The board stream's hash diff pushes them with no new stream.

#### 3.7 Deleted

`TURN_KINDS` loses `nudge` and `handback`, with their `OPENERS` (`turns.ts:7`, `prompts.ts:20-21`). Nothing ever produced either, so no stored row holds them and the strict enum narrows safely. `TASK_MAX` does not move. It follows the longest opener, which is `conflict`'s (`factory.ts:60`).

### 4. Inbox: a function of the card

```ts
// packages/core/src/inbox.ts
export const INBOX_KINDS = ["question", "review", "failed", "revert_failed", "idle", "held_idle"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
export const INBOX_RANK: Readonly<Record<InboxKind, number>> = { question: 0, revert_failed: 0, review: 1, idle: 1, held_idle: 1, failed: 2 };

/** `<kind>:<job>#<attempt>:<instance>`. The instance is the fact that made the item: a question id, a decision's head sha, the failing
 *  stage move id, a merge id, the latest turn id, the driver's `since`. A new instance is a new key, so a dismissed item that comes back is new. */
export const ItemKey = z.string().min(1).max(400).brand<"ItemKey">();

export type InboxAction = "answer" | "approve_merge" | "request_changes" | "retry_job" | "retry_revert" | "steer" | "stop" | "hand_back" | "dismiss";
export const INBOX_ACTIONS: Readonly<Record<InboxKind, readonly InboxAction[]>> = {
  question: ["answer"],                                          // never dismissible
  review: ["approve_merge", "request_changes", "dismiss"],       // request_changes is a steer at stage pr: the `changes { from: "owner" }` turn
  failed: ["retry_job", "dismiss"],
  revert_failed: ["retry_revert", "dismiss"],
  idle: ["steer", "stop", "dismiss"],                            // an interrupted job that nobody moved on
  held_idle: ["hand_back", "dismiss"],
};
export interface InboxItem { key: ItemKey; kind: InboxKind; job: JobId; attempt: AttemptNumber; since: Date; title: string; detail: string; acts: ActionState }

/** Pure. At most one item per card. Exhaustive over Attention["kind"], so a new attention kind does not compile until it decides. */
export function inboxItemOf(card: BoardCard, now: Date): InboxItem | null {
  //   stage failed, any cause            → "failed"   (detail: the failure, "stopped", "closed on GitHub", or the last retry refusal)
  //                                        while now - stageAt ≤ INBOX_FAILED_MAX_AGE_MS (7 days), else null
  //   question, pr_failed                → "question" (pr_failed is the factory's own question)
  //   handover, would_merge              → "review"
  //   revert_failed                      → "revert_failed"
  //   interrupted                        → "idle"
  //   taken_over                         → "held_idle" once now - driverActiveAt ≥ DRIVER_IDLE_MS, else null: a held job has a human on it
  //                                        (driverActiveAt is the projected jobs.driver_active_at, §3.1)
  //   stopping, slot, merging, watching, reverting, reverted, red_preexisting → null
  // Then: a key equal to the card's dismissedItem → null.
  throw new Error("not implemented");
}
export const inboxOf = (cards: readonly BoardCard[], now: Date): InboxItem[] => { throw new Error("not implemented"); };
```

The `failed` item keys on the stage and not on the attention. `attentionOf` returns null for a job that was stopped after a `done` turn (`board.ts:136-149`), and that job must still offer Retry.

**A failed item ages out.** It leaves the inbox once `now - stageAt` passes `INBOX_FAILED_MAX_AGE_MS`, 7 days. `stageAt` is the time of the failing move, the fact the item keys on, so the age does not depend on when the board was read. The job stays on the board and its page, and Retry stays offered there. No other kind ages out. A question, a review, a failed revert, an idle job and a `held_idle` hold each wait for a person however old.

**Items appear and resolve from facts.** No inbox row exists to create, expire or drift. The card is the fold of the log, and the item is the card plus one dismissal comparison. An answer moves the stage, so the question item is gone because the attention is. A retry moves the card to `queued`. A merge, a hand back and a new head each change the card.

**Dismiss** is one fact, `attention.dismissed { attempt, item_key, by, request_id }`, with key `dismiss:<job>:<item_key>`. `recordIntent` refuses it with `item_changed` when `item_key` is not the card's current item. The projection keeps the last key in `jobs.dismissed_item`. A job has one item at a time, and a key carries its instance, so an old key cannot hide a new item. No clock is compared, and a rebuild gives the same answer.

**The badge** is `inboxOf(cards, now).length` over the board feed. The dashboard layout mounts one provider, so one `EventSource` serves the badge and the list. A held job is not counted until it is `held_idle`.

### 5. Activity log: a fold over facts that carry `by`

```ts
// packages/events/src/activity.ts
export const ACTIVITY_ACTIONS = ["filed", "answered", "steered", "interrupted", "stopped", "took_over", "handed_back", "forced_hand_back",
  "approved_merge", "retried_job", "retried_pr", "retried_revert", "dismissed", "ran_command"] as const;
export interface Activity { key: string; at: Date; actor: string /* an ActorId or a legacy login */; action: ActivityAction; job: JobId; attempt: AttemptNumber; detail: string }

/** One row per event type a human can cause. `by` comes from the payload, or from the event's `source` column for job.claimed. */
export const ACTIVITY: Readonly<Record<string, (e: StoredEvent) => { actor: string; action: ActivityAction; detail: string } | null>> = { /* one row per type */ };
export const HUMAN_TYPES: readonly string[] = Object.keys(ACTIVITY);
export function activityOf(events: readonly StoredEvent[]): Activity[] { throw new Error("not implemented"); }
```

| Human action | Fact |
|---|---|
| filed | `job.claimed`. The actor is the event's `source` column, which `claimJob` sets to the person (`jobs.ts:50`) |
| answered | `answer.recorded` |
| steered, interrupted, stopped | `control.requested`. A `pr_closed` stop has `by: factory`, and its `ACTIVITY` row returns null |
| took over, handed back | `driver.changed` (new) |
| merged | `merge.approved`, the person's press. The factory's own merge is not a human action |
| retried | `attempt.retry_requested` (new), `pr_retry.requested`, `revert.retry_requested` |
| dismissed | `attention.dismissed` (new) |
| ran a command | `command.requested` (new). The text is the scrubbed text |
| changed settings | No fact exists. Autonomy is the `FACTORY_AUTONOMY` environment variable, and no setting is editable in the app before Phase 7. The row arrives with the first setting. This is the one named omission |

`registry.test.ts` asserts that every event type whose `OWNERS` entry is `recordIntent` has an `ACTIVITY` row, or a `NOT_ACTIVITY` entry with a reason. A new human fact without one fails the build.

`listActivity(db, { before, limit })` selects from `events` where `type = any(HUMAN_TYPES)`, newest first, through a partial index on `seq` for those types. `resolveActors` maps `user:<id>` to a name from `users` and leaves a legacy login as written. It is the only reader that compares actors.

### 6. Diff, Files and Command

#### 6.1 Which process touches the sandbox

| Operation | Process | Why |
|---|---|---|
| Diff, tree, file read | web, through `Lens` | one API round trip, not a billed task start and a poll. The architecture names web as the reader (§2) |
| Command | the `runCommand` Workflow task | Phase 2 invariant 10: Workflow tasks are the only outside writer, and a command can write the agent's tree |
| Control files | the reactor, unchanged | |

Invariant 10 gains one clause: **web may call three typed reads, and it uploads nothing.** `createLens` returns a `Lens` that has no method taking a command string. `tests/lint-boundary.test.ts` fails when a file under `apps/web` imports `SandboxClient` or `driverHost`.

#### 6.2 The `Lens`

```ts
// packages/driver/src/lens.ts   (host side)
export const WorkspacePath = z.string().min(1).max(1_024).refine(isConfinedRelative, "a relative path inside the workspace, no .. and no NUL").brand<"WorkspacePath">();
export interface LensSlot { sandboxId: SandboxId; workspace: string; base: Sha }               // an attempts row: sandbox_id, workspace_path, base_sha
export type LensRefusal = "no_sandbox" | "expired" | "unreachable" | "timeout" | "not_found" | "not_a_file" | "binary" | "outside_workspace";
export type LensResult<T> = { ok: true; value: T; takenAt: Date } | { ok: false; refusal: LensRefusal; detail: string };

export interface DiffView { base: Sha; files: readonly DiffFile[]; omitted: number; truncated: boolean }
export interface DiffFile { path: string; status: "added" | "modified" | "deleted"; binary: boolean; additions: number; deletions: number; hunks: readonly DiffHunk[] }
export interface DiffHunk { header: string; lines: readonly { kind: "add" | "del" | "ctx"; text: string }[] }
export interface TreeView { rev: "work" | "base"; entries: readonly TreeEntry[]; truncated: boolean }
export interface TreeEntry { path: string; kind: "file" | "link"; size: number | null; changed: "added" | "modified" | "deleted" | null }
export interface FileView { path: string; rev: "work" | "base"; size: number; text: string; truncated: boolean }

export const LENS_LIMITS = { files: 200, diffBytes: 512 * 1_024, fileDiffBytes: 64 * 1_024, fileBytes: 256 * 1_024, treeEntries: 5_000,
  lineChars: 2_000, wallMs: 30_000, cacheMs: 2_000, concurrent: 4 } as const;

export interface Lens {
  diff(slot: LensSlot): Promise<LensResult<DiffView>>;
  tree(slot: LensSlot, rev: "work" | "base"): Promise<LensResult<TreeView>>;
  file(slot: LensSlot, path: WorkspacePath, rev: "work" | "base"): Promise<LensResult<FileView>>;
}
/** Takes the raw SandboxApi (renderSandboxApi), so web never holds a SandboxClient. */
export function createLens(api: SandboxApi, opts: { clock: () => Date; limits?: Partial<typeof LENS_LIMITS> }): Lens { throw new Error("not implemented"); }
```

The inspector's JSON never leaves `lens.ts`. It parses the reply with zod into the types above, then runs `sanitizeDisplay` and `scrubText` on every string.

#### 6.3 How a read runs, and how it coexists with a turn

**The inspector goes inline.** `lens.mjs` is a third bundle from `build:driver`, with no dependency but Node. `createLens` sends it in one exec as a here-document: `node - diff <workspace> <base> <<'LENS_<sha12>'`, then the script and the closing marker. Nothing is uploaded and nothing is installed. `DriverHost.install()` uploads the driver bundle into a sandbox (`host.ts:127-135`), and web never calls it. A sandbox created before a deploy is read the same way, because the script is the web build's own. The path of a `file` read is a validated `WorkspacePath` passed as one quoted argument.

**A read writes nothing in the workspace.** The inspector reuses `changes.ts`'s recipe: a root-owned throwaway `GIT_DIR` that the agent cannot plant a config or a hook in (`rootOwnedRepo`, `changes.ts:62-72`), a throwaway index, `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_REPLACE_OBJECTS`, no system or global config, and git run as the agent uid. It changes one thing. `changes.ts` sets `GIT_OBJECT_DIRECTORY` to the workspace's `.git/objects` (`:70`), so its `git add -A` (`:124`) writes loose objects into the agent's repository. The inspector sets `GIT_OBJECT_DIRECTORY` to a throwaway directory and `GIT_ALTERNATE_OBJECT_DIRECTORIES` to the workspace's, so git reads the agent's objects and writes its own elsewhere. P3-2 found that `git add -A` still changes the agent's `.git` this way, and the inspector adds nothing (Implementation reconciliation, P3-2). A read's only footprint is a temporary directory outside the workspace, which the inspector removes. It takes no lock the agent's git wants, so it runs beside a turn.

- **Diff** is the working tree against the attempt's latest base: `read-tree <base>`, `add -A`, then `diff-index -p --cached --no-color --no-ext-diff --no-textconv --no-renames <base>`. Untracked files count. `attempts.base_sha` is written only by `workspace.prepared` today (`projections.ts:200-202`), so it lags after a conflict turn's `base.refreshed`. The attempts projection gains that case.
- **Files.** `tree work` is `git ls-files` plus `--others --exclude-standard`. `tree base` is `git ls-tree -r`. `file` reads the working tree as the agent uid after a `realpath` check, up to `fileBytes`. A NUL in the first 8 000 bytes is `binary`. The confinement is defence in depth and not a privilege boundary: the uid is the agent's, so a symlink reads only what the agent could read.
- **Who and when.** Every principal with `read_sandbox` may read at any time the sandbox exists: a running turn, a waiting job, a failed attempt in its 3-day window, an earlier attempt until its `keep_until`. No hold is needed. The `attempt` query parameter selects the attempt. After the window, or on a 404 or 410 from Render, the answer is `expired`. A merged job has no sandbox, and its PR link is the diff.
- **Refresh is on demand only.** A tab reads when it opens and when the person presses Refresh. It never reads on a timer and never on a feed event. Any exec resets a sandbox's 15-minute idle clock, so a polling tab would keep a suspended sandbox awake. **The budget:** an open tab costs zero reads after its first. `apps/web/src/lens/reads.ts` allows one read in flight per (job, attempt, kind, path), serves a result again for 2 s, and runs at most 4 reads at a time in the web process. A fifth waits.
- **Resume on demand.** The first exec resumes a suspended sandbox. A read that passes `wallMs` (30 s. P3-2 measured a resume and read at about 0.55 s, so the cap is for hashing a large work tree) answers `timeout`, and the page says "The sandbox is waking. Press Refresh."

#### 6.4 What may reach the browser

Everything a sandbox returns is attacker-controlled. Two pure functions run at the only two exits, the `Lens` parse and the command task's ingest. No raw byte reaches the database or the browser.

```ts
// packages/core/src/sanitize.ts
/** Removes ANSI, CSI and OSC sequences and every C0 and C1 control but \n and \t. Replaces bidi controls (U+202A to U+202E, U+2066 to U+2069)
 *  and zero-width characters (U+200B to U+200F, U+2060, U+FEFF) with a visible marker such as ⟦U+202E⟧. Cuts lines at 2 000 characters. */
export function sanitizeDisplay(text: string): string { throw new Error("not implemented"); }
/** Replaces with [redacted]: LLM_TOKEN_PATTERN and TOKEN_FRAGMENT matches, GitHub token shapes, sk-ant- keys, PEM blocks, and
 *  NAME=value where the name matches SECRET_NAME. */
export function scrubText(text: string): string { throw new Error("not implemented"); }
```

`TOKEN_FRAGMENT` is private to `prompts.ts` today (`:104`), and `SECRET_NAME` lives in the driver's `bin/secrets.ts` (`:4`). Both move to `sanitize.ts`, and their current files import them. `LLM_TOKEN_PATTERN` stays in `llm.ts` (`:144`).

The page renders `<pre>` with React text children only. It never uses `dangerouslySetInnerHTML`, never builds an `<img>` from sandbox bytes, and never renders Markdown or SVG from them, so the strict CSP stays as it is. Sandbox output sits under a "Sandbox output, untrusted" label. The per-turn model token lives in `turns/<turn>/input.json`, outside the workspace and so outside Files. A token the agent wrote into a file is caught by `scrubText`. The sandbox environment is empty today (`apps/workflows/src/services.ts:95`). When repo secrets arrive in Phase 7, their exact values join `scrubText`'s list from the Workflow side.

#### 6.5 The Command box

A command is a human intent that a task runs **at most once**. It is recorded, and it never runs beside a turn.

```ts
// packages/events/src/factory.ts: lifecycle on the attempt stream, output on a command stream
export const commandRequested = defineEvent("attempt", "command.requested", 1, z.strictObject({ id: CommandId, text: z.string().max(COMMAND_LIMITS.textMax), by: name, request_id: z.uuid() }));
export const commandStarted   = defineEvent("attempt", "command.started",   1, z.strictObject({ id: CommandId, run_id: z.string() }));
export const commandEnded     = defineEvent("attempt", "command.ended",     1, z.strictObject({ id: CommandId, outcome: z.enum(["ok", "exit_nonzero", "timeout", "lost", "refused"]), exit_code: z.number().int().nullable(), bytes: z.number().int(), truncated: z.boolean() }));
export const commandOutput    = defineEvent("command", "command.output",    1, z.strictObject({ id: CommandId, seq: z.number().int().nonnegative(), stream: z.enum(["out", "err"]), text: z.string().max(COMMAND_LIMITS.chunkBytes) }));

// packages/core/src/commands.ts
export const COMMAND_LIMITS = { textMax: 2_000, wallMs: 120_000, outputBytes: 256 * 1_024, chunkBytes: 4_096 } as const;
export const commandIdOf = (job: JobId, attempt: AttemptNumber, requestId: string): CommandId => { throw new Error("not implemented"); };   // cmd_ + 24 base32 of sha256
export interface CommandView { id: CommandId; text: string; by: ActorId; state: "requested" | "running" | "ended"; runId: string | null; outcome: CommandOutcome | null; requestedAt: Date }

// packages/db/src/commands.ts
/** The only writer of command.started and command.ended, fenced on the attempt stream. */
export async function recordCommandFact(db: Db, p: JobProgress, fact: CommandFact): Promise<"recorded" | "already" | "conflict"> { throw new Error("not implemented"); }
/** The only writer of command streams (`command:<job>#<attempt>:<id>`). `seq` is the stream version, so a line is never doubled or reordered. */
export async function appendCommandOutput(db: Db, command: CommandRef, chunks: readonly CommandChunk[]): Promise<void> { throw new Error("not implemented"); }
```

- **Who and when.** `recordIntent` with `run_command` asks `jobActions.runCommand` (§3.5). It needs no live turn (`turn_live`: interrupt first), no open command (`command_open`) and a sandbox that exists (`no_sandbox`). It stores the text after `scrubText`. Commands run on the current attempt only. An earlier attempt's kept sandbox is read-only.
- **One fence keeps a command and a turn apart.** Command lifecycle facts are on the attempt stream, which `requestTurn` already reads and fences on. `requestTurn` answers `busy` while a command is `requested` or `running`. `recordIntent` appends `command.requested` against the attempt stream version it read. A steer and a command that race for one attempt both append at one version. One loses and reloads. No lock is added.
- **`decideCommand` rows.** (1) `requested` with a live turn: `wait(on: "turn")`. (2) `requested` and no attached sandbox: `record command_ended { refused }`. (3) `requested`: `dispatch_command`, which starts the `runCommand` task with key `runCommand:<id>:1` and records `command.started`. (4) `running`, the run is over and no `command.ended` exists: `end_lost_command`, outcome `lost`. (5) `running`: `wait(on: "command")`. `decideRelease` returns null while a command is open.
- **The task** (`apps/workflows/src/command/run-command.ts`) resumes the sandbox and holds one `execStream` of `driver exec-command <id> <workspace> <base64 text>`, so no user text is shell-quoted and nothing is uploaded. On the sandbox side the verb spawns `timeout -k 5 120 bash -c 'cd -P -- "$1" || exit 2; exec bash -c "$2"'` as the agent uid (spawn with uid and gid), from `/`, with stdin `/dev/null` and `PATH`, `HOME` and the command's marker `FACTORY_COMMAND=<id>` as the environment. The verb's own refusals (exit 2, a workspace that is not a directory; 3, running as root; 4, the id already ran) reach the task as an ordinary exit code and record as `exit_nonzero` with that code, after the stop. It never runs as root, which alone can read `/opt/factory/git` and the command markers. Every turn's `input.json` is 0644 and the agent uid can read it, and with it a model token that is revoked when its turn ends. Each chunk goes through `sanitizeDisplay` and `scrubText`, then `appendCommandOutput` (4 KiB chunks, 256 KiB in total, then `truncated`). One `command.ended` follows.
- **A killed task is not retried.** `RETRY.runCommand` has no retry, because a command such as `git commit` or a migration is not idempotent. Row 4 records `lost`, the stored chunks stay on the page, and the person runs it again. An `AbortSignal` does not kill a remote process (spike 02 S1), so `timeout -k` is the only limit that holds.
- **Live to the browser.** `appendCommandOutput` sets the job column, so `pg_notify('events', job)` fires and `readJobFeed` returns the lines. No new SSE route exists.

### 7. The watchdog stays retired

Phase 2 §9.4 replaced the PRD's "a quiet job gets one nudge after N minutes and fails after M more" with liveness revival and the 3 h turn deadline. This contract keeps it retired. V1's nudge cancels the running tool call to inject a message, which kills a legitimate 40-minute build, and a quiet turn is not a stuck turn. Takeover needs nothing from a watchdog: `decideTurnHealth` is `world` and is never held. P3-0 edits the four PRD lines that mention the nudge (§4.1, §5.4, §5.5, §6.1) and points `docs/architecture.md` §5.5 at this document.

### 8. The page

The job page gains tabs: **Timeline** (today's page), **Diff**, **Files**, **Command** and **Activity**, with the driver bar above them. `shadcn add tabs` supplies the component, since no `ui/tabs.tsx` exists. An **Attempts** list shows each attempt's cause, PR link, cost, and sandbox state ("kept until" or "expired"). The board card shows "Attempt 2" when the attempt is above 1. Every control keeps Phase 2's rule: visible state comes from the feed fold, never from an action's return value. A disabled control shows the `No` reason from `jobActions`.

### 9. The rows Phase 3 adds to `nextJobStep`

The order after Phase 3, with new and changed rows in bold. The first step that is not a wait and survives the filter wins. Otherwise the earliest wait is returned.

1. `decideStop` 2. `decideRelease` (**keeps every failed attempt 3 days, and waits for an open command**) 3. `decideControl` 4. `decideTurnHealth` 5. `decidePrDispatch` 6. `decidePrRetry` 7. `decideSettle` 8. **`decideRetry`** 9. `decideQuestion` 10. `decideStart` (**prompt from `composeStartPrompt`**) 11. **`decideCommand`** 12. `decidePr` (**held: `decideVerdict`**) 13. `decideEffects` (**held: `decideHumanEffects`**) 14. `decideWatchStep`.

| Addition | Value |
|---|---|
| `JobStep` kinds | `dispatch_command`, `end_lost_command` |
| `ReactorFact` kinds | `attempt_opened`, `retry_refused`, `command_ended` |
| `Effect` op | `close_pr`. `EFFECT_GETS` and `EFFECTS` are records over the op, so the compiler asks for both entries |
| `WaitReason`s | `driver` (a factory step was silenced), `command` |
| `originOf` rows | `factory`: `request_turn` for `start`, `follow_up`, `ci_fix`, `conflict` and `changes:review`, `collect_evidence`, and `perform_effect` for an automatic `merge_pr`, `pr_comment`, `revert_pr` and `merge_revert`. `human`: `request_turn` for `answer`, `steer` and `changes:owner`, `perform_effect` for an owner's `merge_pr` and `close_pr`, `deliver_control`, `dispatch_command`, `end_lost_command`, and the facts `attempt_opened`, `retry_refused` and `command_ended`. `world`: every other step |
| `wantedMerge` | starts no automatic merge while an owner steer of the attempt has no turn yet |

---

## Invariants

Phase 2's fifteen stay true. These Phase 2 lines change:

- **Invariant 6**, the list of intents `recordIntent` writes, grows by `attempt.retry_requested`, `driver.changed`, `attention.dismissed` and `command.requested`. `merge.approved` gets the `OWNERS` entry it lacks today.
- **Invariant 10**, "Workflow tasks are the only outside writer", is unchanged for writes. Web gains three typed sandbox reads through `Lens` (§6.1).
- **§3.4**, "A stop is one intent per job, key `control-stop:<job>`", becomes one stop per attempt. Attempt 1 keeps the key (`stopKey`).
- **§3.4's last row**, "a stopped job's sandbox is not kept", becomes "every failed attempt's sandbox is kept 3 days".
- **Operator decision 8** and `JOB_LIMITS.jobSpendUsd`, "$60 of loop spend per job", become per attempt.
- **§1**, "`reclaim` retires. A new attempt (Retry job) is out of scope". `reclaim` stays retired. A new cause `retry` moves `failed → queued`.
- **§6.4**, the automatic merge, gains one condition. It waits while an owner steer of the attempt has no turn yet (§3.4).
- **`TURN_KINDS`** loses `nudge` and `handback`.
- **`by`** on new facts is an `ActorId` (§1). Stored facts are untouched.

New:

16. **A fact about the job right now belongs to one attempt, and a missing attempt is 1.** Every fold in `loadJobProgress` and every projection of an attempt-shaped `jobs` column reads only the current attempt. A late fact from an earlier attempt changes no current state. Every job-stream event type has an `ATTEMPT_SCOPE` row, and every `jobs` column is in `ATTEMPT_RESET` or in `JOB_WIDE`.
17. **`openAttempt` is the only writer of `attempt.started`.** Attempt n + 1 starts only from `recordJobFact(attempt_opened)`, which needs an open retry request for n and stage `failed`. The attempt, the move `failed → queued` and the wake commit in one transaction.
18. **Attempt n + 1 never starts beside an open PR of attempt n.** The reactor closes the PR first, and a close it cannot make ends the request, not the job.
19. **`recordIntent` is the only writer of `attempt.retry_requested`, `driver.changed`, `attention.dismissed` and `command.requested`.** `recordJobFact` is the only writer of `attempt.retry_refused`. `recordCommandFact` is the only writer of `command.started` and `command.ended`, and `appendCommandOutput` of command streams. `OWNERS` enforces each.
20. **One driver per attempt.** `driver.changed` is written under the `jobs` row lock. A driver never outlives the attempt's working stages.
21. **Takeover is a filter, not a state change.** No stage moves, no turn is cancelled and no fact is rewritten on a take over or a hand back. While a job is held, `nextJobStep` returns no step whose `originOf` is `factory`, and `requestTurn` writes no factory turn. `originOf` is exhaustive over step kinds, turn causes, effect ops and reactor facts.
22. **Stop wins over a hold, and the world is never held.** Stop, release, PR settlement, liveness, observation and a finished turn's PR run while a job is held. A hold never coexists with an automatic merge that can land.
23. **`jobActions` is the one permission function.** The page renders its answer, and `recordIntent` checks it again under the row lock.
24. **The inbox and the activity log are pure.** `inboxItemOf` is a function of a card and `now`. `activityOf` is a fold of facts. Neither has a table, a counter or a state machine.
25. **Web holds `Lens`, never `SandboxClient`.** Web reads a sandbox through three typed verbs. It uploads nothing and changes nothing under a workspace. Every sandbox write is a Workflow task.
26. **A turn and a command never share an attempt's sandbox at once, and a command runs at most once.** Both append against the attempt stream's version, and the `runCommand` task is never retried.
27. **Nothing from a sandbox reaches the database or the browser unsanitized.** `sanitizeDisplay` and `scrubText` run at the `Lens` parse and at command ingest, the only two exits. The browser renders React text children only.
28. **An earlier attempt's sandbox is kept until its `keep_until`, and only the sweeper releases it.** The reactor loads one attempt.

## Kill matrix

**New reactor steps.** "Fenced" is as in Phase 2: the append carries the version of the stream the reactor loaded.

| Step | Fact before | Side effect | Fact after | A crash between, then the next run |
|---|---|---|---|---|
| `perform_effect close_pr` | `effect.started` (fenced) | read the PR, upsert the marker comment, `PATCH state=closed` | `effect.finished` | reads again: the PR is closed, so `already_closed`. After a crash between the comment and the PATCH (`after-close-comment`), the comment is found by its marker and edited, not repeated |
| `record attempt_opened` | `attempt.retry_requested` | none | `attempt.started` + `job.stage_changed` (cause `retry`) + wake, one transaction (fenced) | nothing committed: decides again. Committed: the stage is `queued`, and row 1 of `decideRetry` is null |
| `record retry_refused` | `attempt.retry_requested` | none | `attempt.retry_refused` (keyed per request) | the key returns the first |
| `request_turn` (attempt n + 1, cause `start`) | | compose from the brief | `turn.requested` | Phase 2's key `turn-requested:<job>#<n+1>:start` |
| `dispatch_command` | `command.requested` | `startTask runCommand`, key `runCommand:<id>:1` | `command.started` (keyed per command) | the same key returns the same run |
| `end_lost_command` | `command.started` | `check_run` | `command.ended { lost }` | the key `command-ended:<id>` returns the first end |
| a driver change | | | `driver.changed`, and for a hand back with a note or after commands a `control.requested` steer, one transaction under the row lock | a double click returns the first by its key |

**`runCommand` crash points** live in `apps/workflows/src/command/crash.ts`, and `smokeTakeover` passes them.

| Crash point | State left | Next run | Invariant |
|---|---|---|---|
| `after-upload` | the script is on the sandbox, no output | no retry. The reactor sees the run over with no `command.ended` and records `lost` | a command runs at most once |
| `after-output-commit@seq3` | three chunks stored | the same: `lost`. The chunks stay, and the page shows them | no line is doubled or reordered |
| `after-exit` | the exit is known, `command.ended` is not written | `lost`. The exit code is on the sandbox and is not trusted | the person runs it again |

**Concurrency and outside events.**

| Situation | What happens |
|---|---|
| Retry is pressed twice, or by two people | the `jobs` row lock serializes them. The second gets `retry_open` and the first note |
| Retry is pressed on a stale tab after attempt 2 started | `jobs.attempt` is not `from`, so `stale_attempt` |
| An `openPr` run of attempt 1 is alive when Retry is pressed | `decideRetry` waits for the run, so no push follows the close |
| A human merges attempt 1's PR in the seconds before the close | `close_pr` reads `merged`. `decideSettle` moves the job `failed → merged`, and the request is void |
| A human pushed to attempt 1's branch | the head is not owned, so `retry_refused { pr_not_owned }`. The job stays `failed`. The owner closes the PR and presses Retry again |
| GitHub refuses the close | `retry_refused { close_refused }` with GitHub's message. Attempt 2 does not start |
| A human reopens the superseded PR later and merges it | not seen. Accepted (Tradeoffs) |
| A late `pr.opened`, `pr.failed` or `turn.requested` from attempt 1 after attempt 2 started | `ofCurrentAttempt` matches no row, and the reactor loads attempt 2 only |
| Stop is pressed on attempt 2 after attempt 1 was stopped | the key is `control-stop-a2:<job>`, a real stop |
| A steer was applied in attempt 1 | the fold keeps only the current attempt's controls, so attempt 2 never sends it again |
| A take over lands while the reactor is about to start an automatic merge | `effect.started` and `driver.changed` race on the job stream. If the effect commits first the take over is refused `merging`. If the take over commits first the effect conflicts and the reload is held |
| A take over lands while the reactor is about to request a loop turn | `requestTurn` reads `jobs.driver` under the row lock and answers `conflict`. A turn requested before the hold runs, and the driver may interrupt it |
| Two people take over at once | the row lock gives one `driver.changed` and one `held_by`. Two owners forcing one hold each name the driver they displace, so the second finds the first's hold and gets `held_by` |
| A merge effect for an older head is open when a job is taken over | the held variant of `decideEffects` does not perform it. After the hand back its pinned PUT answers `head_moved` |
| A hand back while a command runs | `command_open`. The command ends within 120 s |
| A hand back after commands, with no free slot | the steer waits for a slot. `wantedMerge` starts no automatic merge until the steer has its turn |
| A steer and a command race for one attempt | both append at one attempt-stream version. One loses, reloads, and sees `busy` or `turn_live` |
| The driver closes the tab | nothing happens. After 4 hours the inbox shows `held_idle` |
| The job is stopped, or its PR is closed or merged, while held | `world` steps run and the job ends. A terminal job has no driver |
| A command is open on a failed job when Retry is pressed, or when its 3 days end | `decideRetry` and `decideRelease` wait for the command |
| A `Lens` read while the agent runs `git commit` | the read takes no lock. It may see half of a write, which the next read corrects |
| Two tabs press Refresh at once | one read runs, and both get its result |
| A deploy in the middle of `runCommand` | the old run finishes on old code. Nothing retries it |

---

## Synthesis decision

Three runners designed Phase 3 from the same brief: runner 1 (opus), runner 2 (fable @high) and runner 3 (sonnet). A read-only cross-judge read all three end to end and checked their claims against `main` at `5c44d3e`.

| Criterion | A, runner 1 (opus): "every decider declares whom it moves the job for" | B, runner 2 (fable @high): "attempt epochs, a hold, a command as a turn" | C, runner 3 (sonnet): "human facts per attempt, takeover as a filter" |
|---|---|---|---|
| Correct under failure | 4 | 4 | 3 |
| Interface depth, one way | 3 | 5 | 4 |
| Safety | 4 | 3 | 4 |
| Fit to facts and code | 4 | 4 | 5 |
| Sequencing | 4 | 3 | 4 |
| Operator experience | 4 | 4 | 5 |
| **Total** | **23** | **23** | **25** |

**Base: runner 3.** It isolates the attempt rule as the first PR, with readers before writers. `jobActions` is one permission function that the page renders and `recordIntent` checks again. `originOf` is exhaustive. Its commands run at most once. It has the most accurate grounding, and it is the only candidate that saw `changes.ts` write into the agent's object store. The judge and the root picked the same base independently.

**Grafts.**

- From runners 1 and 2: a take over is refused while `jobs.merging` is set, while a stop is pending, and while the attempt has no turn (§3.1). This removes runner 3's cancel of a held automatic merge, its change to `halted`, and its hold epoch in `mergeEffectId`.
- From runner 2: the inspector goes inline with each read, with a single flight, a 2 s cache and 4 reads at a time (§6.3). It is combined with runner 3's alternate object directory, so a read neither uploads nor writes into the agent's `.git`.
- From runner 2: `ATTEMPT_RESET` as one object, the earlier-attempt guard on every attempt-shaped projection, one `openAttempt` writer, and the two `OWNERS` gaps (§0).
- From runner 2, adapted: a hand back carries a note, the note becomes a steer, and command edits are pushed by that steer's turn (§3.4).
- From runner 2, added in synthesis and not in the root's list: `requestTurn` refuses a factory request while a job is held (§3.2). It closes for turns the race that the `merging` refusal closes for merges.
- From runner 1: the compile-forced origin tables and the decider-class test (§3.2, P3-8), the split of `decidePr` into loops and verdict, used here as its held variant, and a command on a failed job's kept sandbox (§3.5).
- From the root and the judge, fixes no runner supplied: both spikes as the first box of the first PR that depends on them (P3-2, P3-5). `dispatch_pr` and `revive_pr` are `world`. A refused close ends the request and attempt 2 does not start. `held_idle` after 4 hours. Diff and Files refresh on demand only, with a stated budget. The loop cap is per attempt with no gate on the job total.

**Corrections found while checking the base against the code.**

- `effect.started` already has an `attempt` field, the effect's try number (`factory.ts:309`). The job attempt is `job_attempt`.
- `runTurn` opens a done turn's PR itself (`run-turn.ts:21-23`), so classing `dispatch_pr` as `factory` never kept a held job's PR closed.
- `decideControl` makes no turn for a steer when the attempt has none (`job-steps.ts:397-398`). A take over of such a job is refused, not steered.
- `decidePr` mixes origins as `decideEffects` does (`job-steps.ts:444-451`). Both get a held variant.
- `jobActions` takes a `MergeOffer`, and `BoardCard` omits its inputs (`board.ts:77`, `:98-110`). The card gains `acts`.
- `attentionOf` returns null for a job stopped after a `done` turn (`board.ts:136-149`). The `failed` inbox item keys on the stage.
- `PATCH /pulls/{n}` has no `sha` pin. The close is read-first, not pinned.
- `attempts.base_sha` lags after `base.refreshed`. This is proven, not assumed. The attempts projection has no such case (`projections.ts:188-210`).
- `changes.ts` sets the object directory at line 70 and runs `add -A` at line 124. `job-steps.ts` has a private helper named `originOf` (`:693`), which is renamed. A lint rule requires `await requireOwner()` first in every server action, and it is extended.

**Rejected.**

- Runner 2's epoch offset. A zombie attempt-1 fact appended after the retry still lands in the new epoch, and the boundary sits on a read offset that no type sees. The guards and the per-fact attempt give the same isolation explicitly, with no column to backfill.
- Runner 2's command as a turn. A revival could run a command twice, and a command is not idempotent. It also brings capacity, model tokens and the 8 000-character output cap into a shell command.
- Runner 1's command pipeline where it differs from runner 3's: generations and revival for commands, and an `activity` projection table.
- Runner 3's hold epoch and its cancel of a held automatic merge, replaced by the `merging` refusal.
- Runner 3's upload of the driver bundle from web (`DriverHost.install()`), replaced by the inline inspector.
- Runner 2's Diff refresh after feed events. Refresh is on demand only.
- A `handback` turn kind (runners 1 and 2). A steer carries the note, and the kind is deleted with `nudge`.

## Tradeoffs accepted

- We accept no lease and no automatic hand back, in exchange for a sleeping laptop never returning a job to the factory. A forgotten hold shows as `held_idle` after 4 hours, and an owner can force a hand back.
- We accept one function, `originOf`, that every new step kind, turn cause and effect op must answer, in exchange for takeover not being a convention inside each decider.
- We accept that a take over is refused while a merge is open or retrying, for up to about 16 minutes, in exchange for no cancelled merge and no race with a PUT.
- We accept that a turn running at take over keeps running and may push, in exchange for takeover never destroying work. Interrupt is one click away.
- We accept that command edits reach the PR through an agent turn, in exchange for one push path through `openPr` and its checks. The hand back costs one model turn when commands ran.
- We accept closing the old attempt's PR, a new GitHub write that can be refused, in exchange for no merge of attempt 1 under attempt 2. A refused close leaves the job `failed` until the owner closes the PR.
- We accept that a human who reopens and merges a superseded PR is not seen, in exchange for not polling every old PR of every job.
- We accept that a retry can spend $60 again, in exchange for a retry that can loop and merge. The job total is shown, and the PRD never enforces spend.
- We accept keeping every failed attempt's sandbox for 3 days, stops included, in exchange for inspecting the attempt a person chose to retry.
- We accept that web can exec in a sandbox in principle, since it already holds the account-wide Render key, in exchange for a read in one round trip. `Lens`, the lint test and the inline constant script keep the code to three reads.
- We accept a temporary directory per read inside the sandbox, in exchange for a diff that includes untracked files and never touches the agent's index or object store.
- We accept commands that run at most once and can end `lost`, in exchange for never repeating a `git commit` after a kill.
- We accept Diff and Files that go stale until Refresh, in exchange for an open tab that never keeps a sandbox awake.
- We accept takeover for one user now. The owner holding a job against the factory is useful by itself, and members are Phase 7.
- Things that look like oversights but are not:
  - The merge decision ignores the hold. `decideVerdict` still records `merge`, and the filter withholds the effect.
  - A held job is not in the inbox. A human is on it.
  - An owner-stopped job is a `failed` inbox item. Retry is its natural next step, and Dismiss removes it.
  - A hand back writes no turn of its own kind. The note is a steer.
  - Commands run on the current attempt only. An earlier attempt's kept sandbox is read-only.

## Alternatives considered

- **A check of the driver in each decider, plus `heldBy` in the merge input.** Three or four edits today. The next automatic step is correct only if its author remembers the check. It lost on "a change that looks right from one file is right for the whole repo".
- **Takeover as a stage, or `jobs.takeover_by` with a Key Value lease** (the first sketch in architecture §5.5). A stage for a human's presence needs a return stage and a rule for every report that arrives meanwhile. A lease is a second store that can disagree with the log, and it changes a job's holder when a laptop sleeps.
- **Attempt epochs on the job stream** (runner 2). One read offset hides the scoping rule from every author. It needs a column, a backfill that must equal `db:rebuild`, and a boundary no type sees.
- **An `inbox_items` table and an `activity_log` table** (architecture §4). Each is a second copy of facts the log has, able to drift. Phase 2 refused both.
- **Retry as a web-side start, with the old PR left open.** Instant, and it starts an attempt beside a live effect, leaves two PRs with one title, and needs a watch per old PR.
- **Diff and Files through a Workflow task, or a raw `SandboxClient` in web.** The first adds a billed task start and a poll to every click. The second gives every future route a general `exec`.
- **The Command box as a turn kind** (runner 2). It reuses ingest and revival. A revived command could run twice, and a turn brings capacity and model tokens that a shell command does not need.
- **Bringing the watchdog back.** One nudge after a quiet period cancels the running tool call. Liveness revival and the 3 h deadline already bound a turn.

---

## Units and PRs

One linear stack: each PR depends on the one before it. Each PR ends in unit tests that fail without the change, and in a live check on Render that the root agent runs: the deployed web service in a browser, tasks through `POST /v1/task-runs` with `RENDER_API_KEY`, and `gh` reads (and, where stated, `gh` writes to the demo repo). A **review-gated** PR lands only after the operator sees its screenshots. A spike is the first box of the first PR that depends on its answer, as P2-17 ran its revert spike. A deviation goes into Implementation reconciliation before its PR closes. The next migration is 0024.

**P3-0: this document.**
- Files: `docs/phase-3-contract.md`, `prd.md` (§4.1 and §5.4 "watchdog nudges", §5.5 "stays stuck after one nudge", §6.1 "Watchdog"), `docs/architecture.md` §5.5 (a pointer to this document).
- No code. No live check.

**P3-1: the attempt rule, readers first.**
- Files: `packages/events/src/{factory,define,registry}.ts` (`attempt.started.retry?`, `control.requested.attempt?`, `effect.started.job_attempt?`, cause `retry`, `ATTEMPT_SCOPE`, every new spec registered with no writer, the `command` stream kind), `packages/core/src/{stages,controls,sweep}.ts`, `packages/db/src/{attempts,intents,job-progress,projections,jobs,store,sweep,streams,effects}.ts`, `packages/db/drizzle/0024_attempt_scope.sql` (`attempts.keep_until`).
- Contract: §0. Each later PR that adds a `jobs` column adds it to `ATTEMPT_RESET`, and the column test forces it.
- Unit tests: `intents.test.ts` "attempt 1's stop key is still control-stop:<job>, and attempt 2's is control-stop-a2:<job> and writes" (fails today: the second stop answers ok and writes nothing). `job-progress.test.ts` "a stop, a steer and an interrupt of attempt 1 are absent from attempt 2's progress" and "a merge effect of attempt 1 does not block attempt 2's merge" (both fail today). `projections.test.ts` "attempt.started applies ATTEMPT_RESET", "a late pr.opened from attempt 1 after attempt 2 started changes no row" (both fail today), "every jobs column is in ATTEMPT_RESET or JOB_WIDE", and "db:rebuild equals the live projection with an attempt 2 in the log". `stages.test.ts` "failed → queued is accepted only for cause retry". `registry.test.ts` "a stored attempt.started {}, a control.requested with no attempt and an effect.started with no job_attempt still parse" and "every job-stream type has an ATTEMPT_SCOPE row". `store.test.ts` "append refuses attempt.started and merge.approved" (fails today). `deliveries.test.ts` "the SQL and the TypeScript branch formulas agree for attempts 1 to 5". `sweep.test.ts` "an earlier attempt is kept until keepUntil and swept after". `intents.test.ts` (real Postgres) "an intent that holds the jobs row lock and a reactor fact that projects to jobs both finish" (see Risks, the deadlock).
- Live check: deploy alone. Run `db:rebuild` against a copy of the production database and compare every `jobs` and `attempts` row with the live ones (the script is in the PR): identical. Stop a smoke job from the page: its key in `events` is `control-stop:<job>`. `auditTurn` passes on a fresh `smokeTurn`. Nothing in the UI changes.

**P3-2: the `Lens`, with its spike.** **The spike runs first:** the ops task `spikeLens { job }` sends the inline inspector through `SandboxApi.exec` to a job sandbox on the demo repo, once while a turn runs and once after the sandbox has been suspended for 16 minutes. It records whether the exec accepts the script's size, the resume latency, the time of `git add -A` into the alternate object directory, and whether `find .git -newer <marker>` is empty afterwards. If the exec refuses the script or the agent's `.git` changed, record the result and stop the unit for the operator.
- Files: `apps/workflows/src/ops/spike-lens.ts`, `packages/driver/src/lens.ts`, `packages/driver/src/bin/lens.ts`, `packages/driver/scripts/build.ts` (the third bundle), `packages/core/src/sanitize.ts` (with `TOKEN_FRAGMENT` and `SECRET_NAME` moved in), `packages/db/src/projections.ts` (`base.refreshed` writes `attempts.base_sha`), `apps/web/src/{services,lens/reads}.ts`, `apps/web/src/app/api/jobs/[id]/lens/[kind]/route.ts` (behind `requireOwner` until P3-4), `tests/lint-boundary.test.ts`.
- Contract: §6.1 to §6.4. No UI.
- Unit tests (real git through `tests/hermetic-git.ts`): `driver/bin/lens.test.ts` "diff includes untracked files and equals git diff of a throwaway clone", "the agent's .git is byte-identical after diff, tree and file" (fails with `changes.ts`'s object directory), "a symlink out of the workspace is outside_workspace", "a file over 256 KiB is truncated and a NUL file is binary", "a hostile repo config and hook are not run". `core/sanitize.test.ts` "ANSI, OSC, bidi and zero-width are removed or marked", "an sft1. token and a ghp_ token are redacted", "a 1 MB line is cut". `driver/lens.test.ts` "the reply parses into domain types, and a malformed reply is unreachable". `web/lens/reads.test.ts` "two identical reads share one exec, a third within 2 s gets the cached result, and a fifth concurrent read waits". `projections.test.ts` "base.refreshed moves attempts.base_sha" (fails today). `lint-boundary.test.ts` "apps/web may not import SandboxClient or driverHost" (fails with such an import).
- Live check: with the owner's session, call the route for a job whose turn is running. The diff equals `git diff` taken by hand through a sandbox exec within one write, and `auditTurn` passes for the turn. Plant a file with ANSI, U+202E, `<script>` and a fake `sft1.` token: the JSON shows it marked and redacted. Call it for a sandbox suspended 16 minutes: record the latency and set `LENS_LIMITS.wallMs` from it. Ten reads leave `find .git -newer` empty.

**P3-3: the Diff and Files tabs.** Review-gated.
- Files: `apps/web/src/components/job/{tabs,diff,files}.tsx`, `apps/web/src/components/ui/tabs.tsx` (shadcn), `apps/web/src/app/(dashboard)/jobs/[id]/page.tsx`.
- Contract: §6.3 (refresh), §8.
- Unit tests: `web/components/job/diff.test.tsx` "the tab reads once on open and once per Refresh press, and never on a feed event or a timer" (fake timers and a counted fetch). "a timeout shows the waking message with Refresh, and expired shows the PR link". "sandbox text is rendered as text children under the untrusted label".
- Live check: open a running job's Diff tab, watch the agent edit a file, press Refresh: the change appears. Leave the tab open 20 minutes on an idle job: the sandbox is `suspended` (`GET /sandboxes/{id}`), which proves the tab does not keep it awake. Open Files, read a file and a base-revision file. Screenshots of both tabs.

**P3-4: actors, roles and the activity log.** Review-gated.
- Files: `packages/core/src/actors.ts`, `apps/web/src/principal.ts`, `apps/web/src/jobs/{actions,start-job}.ts` and the `Lens` route (every action takes a `Principal`), the `factory/actions-require-owner` rule, `packages/db/src/{intents,activity}.ts`, `packages/db/drizzle/0025_activity_index.sql`, `packages/events/src/activity.ts`, `apps/web/src/app/(dashboard)/activity/page.tsx`, `components/activity/*`, the job page's Activity tab.
- Contract: §1, §5.
- Unit tests: `core/actors.test.ts` "a bare login parses as legacy, user:<id> as user, and can(member, change_settings) is false". `events/activity.test.ts` "every event type owned by recordIntent has an ACTIVITY row" (fails for an intent type added without one), "a pr_closed stop by factory is not activity", "job.claimed's actor is the event's source". `db/activity.test.ts` "listActivity pages newest first across jobs, and the plan uses the partial index", "resolveActors leaves a legacy login as written". `db/intents.test.ts` "in a two-principal world a member's intent writes user:<member id>". `lint-boundary.test.ts` "an action that starts with await requirePrincipal() passes, and one with neither gate fails".
- Live check: from the dashboard, file a job, answer a question, steer, interrupt and stop. `/activity` lists each with its actor within 2 s of the click, newest first, and the job's Activity tab shows the same rows. Phase 2 facts show their login. Screenshot both.

**P3-5: Retry job, the backend.** **The spike runs first:** the ops task `spikeClose { number }` calls `closePull` with the `comment` grant on a throwaway open PR in the demo repo and records GitHub's answer. If the token is refused, record the message and stop the unit for the operator. The fallback is to comment and leave the PR open, which drops invariant 18.
- Files: `apps/workflows/src/ops/{spike-close,smoke-retry}.ts`, `packages/github/src/close.ts`, `packages/core/src/{retry,job-steps,prompts,effects,stages}.ts` (`decideRetry`, `composeStartPrompt`, `close_pr`, `decideRelease` keeps every failed attempt, spend per attempt, `turnOrigin`), `packages/db/src/{intents,job-progress,projections,attempts,board}.ts` (`retry_job`, `attempt_opened`, `retry_refused`, `jobs.retry`, the `keep_until` projection), `packages/db/drizzle/0026_jobs_retry.sql`, `apps/workflows/src/job/{perform,effects}.ts`, `apps/workflows/src/services.ts` (an env override of `keptSandboxMs`, read beside `jobSpendCapUsd`), `packages/testing/src/github.ts` (PATCH pull).
- Contract: §2, §9.
- Unit tests: `job-steps.test.ts` "every row of decideRetry", "decideStart's prompt for attempt 2 holds the note, the failure and the new branch, and for attempt 1 equals the task byte for byte" (fails today), "a failed job of any cause keeps its sandbox until stageAt + 3 days" (fails today for stop and closed), "the loop cap counts the current attempt's spend only". `prompts.test.ts` "the note is quoted as data, a planted <<< is defused, and a later turn's origin block still carries the retry". `db/intents.test.ts` "retry_job refuses a job that is not failed, a stale attempt and attempt 5", "a second retry while one is open returns retry_open with the first note", "after retry_refused a new request is admitted". `db/job-progress.test.ts` "recordJobFact(attempt_opened) commits the attempt, the move and the wake in one transaction, and a crash before the commit leaves the request open". `workflows/job/effects.test.ts` "close_pr on an owned open PR comments once and closes", "close_pr on a PR merged meanwhile returns merged and sends no PATCH", "a moved head is refused and the PR stays open", "a crash after the comment edits it and does not repeat it". `db/requests.test.ts` "a retried job with no free slot stays queued and is kicked". `sweep.test.ts` with a recorded `keep_until`.
- Live check (no UI yet, so `smokeRetry { job }` records the intent): run `smokeTurn` to a PR, stop it, run `smokeRetry`. The old PR gets the "superseded" comment and closes (`gh pr view`). Attempt 2 starts on `factory/<key>-a2` with a new sandbox, its first prompt in `input.json` carries the note and the failure, a PR opens, and `auditTurn` passes for both attempts. With the kept window set to 10 minutes, attempt 1's sandbox is alive 5 minutes after the retry and terminated by the next sweep after 10. For a second job, push a commit to attempt 1's branch with `gh` first: the retry is refused `pr_not_owned`, the job stays failed, and after `gh pr close` a second `smokeRetry` starts attempt 2. The P3-2 route reads attempt 1's Diff inside its window and answers `expired` after it.

**P3-6: Retry job, the page.** Review-gated.
- Files: `apps/web/src/jobs/actions.ts` (`retryJob`), `apps/web/src/live/{timeline,job-view}.ts` (one view per attempt, dividers), `components/job/{attempts,retry-form}.tsx`, `components/board/*` (the attempt label, the job total), `packages/core/src/board.ts` (`ActionState`, `jobActions(state, me)` with `retryJob`, `BoardCard.acts`), `packages/db/src/board.ts` (`loadBoardRow`).
- Contract: §2, §3.5, §8.
- Unit tests: `live/timeline.test.ts` "attempt.started starts a new attempt view: the note shows, the old stop does not read as stopping, Turn 1 appears once per attempt, and view.pr is the new attempt's" (fails today). `core/board.test.ts` "jobActions keeps Phase 2's merge and retryRevert answers for every Phase 2 fixture", "retryJob is offered only on a failed job with no open request, and each refusal names its reason", "the card of a retried job shows attempt 2 and the job total". `jobs/actions.test.ts` "retryJob maps each refusal to a message".
- Live check: a stopped job's page offers Retry with a note box. Press it. The page shows a divider "Attempt 2", the note, the closed PR as superseded and attempt 1's sandbox "kept until <date>". The card says attempt 2, queued and then running. The Attempts list shows attempt 1's cause and cost. A refused retry shows GitHub's message and the next step. Screenshots before, during and after.

**P3-7: the inbox.** Review-gated.
- Files: `packages/core/src/{inbox,board}.ts`, `packages/db/drizzle/0027_jobs_dismissed_item.sql`, `packages/db/src/{intents,projections,board}.ts` (`dismiss`, `questionId`, `turnId`), `apps/web/src/{jobs/actions,live/use-board-feed}.ts` (`dismissItem`, the provider), `app/(dashboard)/{layout,inbox/page}.tsx`, `components/inbox/*`, the nav badge, `apps/workflows/src/ops/smoke-inbox.ts` (dev only: fixture jobs for kinds that cannot be produced on demand).
- Contract: §4.
- Unit tests: `core/inbox.test.ts` "one row per Attention kind" (a new kind fails to compile), "a job stopped after a done turn is a failed item" (fails if the item keys on the attention), "a question item's key holds the question id and its only action is answer", "a dismissed key hides the item and a new head gives a new key", "inboxOf sorts by rank and then by age". `db/intents.test.ts` "dismiss with a stale item key returns item_changed", "a question cannot be dismissed". `db/projections.test.ts` "db:rebuild reproduces jobs.dismissed_item". `web/live/use-board-feed.test.ts` "the badge count equals inboxOf over the same feed and drops when a card leaves".
- Live check: four items on the live page without touching the database: an agent question, a review (the demo repo hands a PR over), a failed job (stop one), and `smokeInbox` for `revert_failed` (a labelled fixture). Answer: the question item goes and the badge falls. Press Merge in the review item: it merges and the item goes. Dismiss the failed item and reload: still gone. Retry another failed job from its item: gone, and attempt 2 starts. The badge matches the list at every step. Screenshot the page and the badge.

**P3-8: takeover.** Review-gated.
- Files: `packages/core/src/{takeover,job-steps,board,turns,prompts}.ts` (`originOf` and its tables, `DECIDERS` with the two held variants, `wantedMerge`'s steer condition, `TURN_KINDS` and `OPENERS` lose `nudge` and `handback`), `packages/db/drizzle/0028_jobs_driver.sql` (`driver`, `driver_since`, `driver_active_at`), `packages/db/src/{intents,job-progress,projections,board,requests}.ts` (`take_over`, `hand_back`, the driver fold, the factory check in `requestTurn`), `apps/web/src/jobs/actions.ts`, `components/job/driver-bar.tsx`, the card chip, the `held_idle` item, `apps/workflows/src/ops/smoke-takeover.ts`.
- Contract: §3.
- Unit tests: `db/projections.test.ts` "jobs.driver_active_at moves on the driver's own steer, interrupt, answer and command, not on another person's, and db:rebuild reproduces it". `core/takeover.test.ts` "a hand back at waiting after commands writes no steer and commits; the answer prompt carries the command lines" and "wantedMerge starts no automatic merge from a hand back at waiting until the answer turn's openPr settles, though the turn was requested and reported pr". `core/takeover.test.ts` "originOf answers for a fixture of every JobStep kind, every turn cause, every effect op and every reactor fact" and "DECIDERS names every exported decide function exactly once" (the decider-class test). "under every held fixture nextJobStep returns no factory step, the decision is still recorded at a red head, and an owner's approved merge is returned behind an open comment effect". "world steps run while held: a dead run is revived, a merged PR settles, a stop ends the job, a done turn's PR is dispatched". `core/job-steps.test.ts` "a job that is not held gives the same step as Phase 2 for every Phase 2 fixture", "after a hand back a red head gets its fix round and an already fixed head gets none", "no automatic merge starts while an owner steer has no turn". `db/intents.test.ts` "two take overs race on the row lock: one driver and one held_by", "take over is refused while jobs.merging is set, while a stop is pending, on a terminal job and on an attempt with no turn", "a hand back with a note writes driver.changed and one steer in one transaction", "a hand back after a command writes the fixed steer", "a hand back by another member is refused and by an owner is how: force", "attempt 2 has no driver". `db/requests.test.ts` "a factory turn request while a driver is set returns conflict, and an owner's steer does not". `core/board.test.ts` "jobActions for a member, for the driver and for an owner". `core/turns.test.ts` "TURN_KINDS has no nudge or handback, and TASK_MAX is unchanged".
- Live check: run `smokeTurn` to an open PR on the demo repo with CI. Take over from the dashboard. The card says "Taken over by you", and `observe_pr` still runs. Push a conflicting commit with `gh`: no conflict turn starts. Hand back: the conflict turn starts and the job goes on. Second job: take over while a turn runs. The turn ends `done` and its PR opens. Steer it, interrupt it, then hand back with a note: a steer turn starts with the note. Third: with autonomy `auto` and a green confident PR, press Take over while the merge effect is open (`crashAt` before the PUT holds it open): refused `merging`. Fourth: take over, then Stop: the job fails and its sandbox is kept. Fifth: take over, then `gh pr merge` by hand: the card moves to Merged. Screenshot each state and each disabled control's reason.

**P3-9: the Command box.** Review-gated.
- Files: `packages/events/src/factory.ts` (the writers go live), `packages/core/src/{commands,job-steps,dispatch}.ts` (`decideCommand`, `TaskName` and `RETRY` gain `runCommand`), `packages/db/src/{intents,commands,requests,job-progress}.ts`, `packages/driver/src/bin/{exec-command,main}.ts`, `apps/workflows/src/{command/run-command,command/crash,index}.ts`, `apps/web/src/jobs/actions.ts`, `components/job/command-box.tsx`, `apps/web/src/live/timeline.ts` (the command fold), the hand back dialog's command count.
- Contract: §6.5, §3.4.
- Unit tests: `core/job-steps.test.ts` "every row of decideCommand", "a request_turn step becomes a wait while a command is open", "decideRelease and decideRetry wait for an open command". `db/requests.test.ts` (real Postgres) "requestTurn is busy while a command is open, and a steer and a command that race get one winner". `db/intents.test.ts` "run_command is refused for a non-driver, with a live turn and with a second open command, is offered on a failed job's kept sandbox without a hold, and stores the scrubbed text". `workflows/command/run-command.test.ts` "output is sanitized and scrubbed before the database and capped at 256 KiB with truncated", "a killed run is not retried and ends lost". `driver/bin/exec-command.test.ts` "runs as the agent uid and never root, the environment holds PATH and HOME only, and a 125 s command is killed at 120 s".
- Live check: take over, interrupt, run `bun test` in the workspace. Output reaches the page within 2 s of the first line, the activity log records it with the actor, and `command.ended` is `ok`. `id` shows the agent's uid, `printenv` shows no secret, and `cat /opt/factory/git/*` is refused. A command that prints a planted token and ANSI shows redacted and cleaned. `sleep 200` ends `timeout` at 120 s. `DELETE` the run in the middle of a command: `lost` within one reactor wake, and no retry. Start a command and press Steer at once: one wins. Hand back while it runs: `command_open`. Edit a file with a command and hand back with no note: the fixed steer starts, and the PR gets a new head with the edit before any merge. On a failed job, run `git status` without taking over.

**P3-10: acceptance, the crash suite and the docs.** Review-gated.
- Files: `apps/workflows/src/ops/smoke-takeover.ts` (steer, take over, run a command, hand back and merge as one run), `apps/workflows/src/job/crash.ts` (the Phase 3 crash points), `docs/architecture.md` (§6.2 and the table rows for `jobs.takeover_by`, `inbox_items` and `activity_log`), `docs/phase-2-contract.md` (a pointer under each changed line).
- Unit tests: `tests/docs-links.test.ts` "every Phase 2 line named in Invariants carries a pointer to this document".
- Live check: PRD acceptance 5 on the demo repo: steer a job, take over, run a command, hand back, and the job merges. Then each crash point of this document in turn (`after-close-comment`, `after-upload`, `after-output-commit@seq3`, a deploy in the middle of `runCommand`). Record each result in Implementation reconciliation.

---

## Proven versus assumed

PROVEN means read in the code at `5c44d3e`, or quoted from the repo's docs and spikes. ASSUMED means inferred or remembered. "Not relied on" means the design is correct either way.

| Fact | Source | Status | Settled by |
|---|---|---|---|
| `attempt.started`'s payload is the empty strict object | `events/factory.ts:36` | PROVEN | |
| `OWNERS` has no entry for `attempt.started` or `merge.approved` | `db/store.ts:79-87` | PROVEN | |
| `effect.started.attempt` is the effect's try number | `events/factory.ts:309`, `db/job-progress.ts:154` | PROVEN | |
| The stop key is `control-stop:<job>`, and a second stop answers ok without a write | `db/intents.ts:79`, `:87-88` | PROVEN | |
| The fold reads the job stream from 0 and takes the stop and the controls unfiltered | `db/job-progress.ts:112`, `:254` | PROVEN | |
| Spend is summed over every turn of the job | `db/job-progress.ts:246` | PROVEN | |
| `attempt.started`'s projection resets only `attempt`, `rounds`, `decision`, `merging` | `db/projections.ts:81` | PROVEN | |
| A late `pr.opened` writes `jobs` by job id | `db/projections.ts:94` | PROVEN | |
| `jobs.merging` is set by `merge.approved` and by `effect.started` for `merge_pr`, and cleared at the effect's end or by a decision at another head | `db/projections.ts:114`, `:121`, `:126`, `:136` | PROVEN | |
| `effect.started` is fenced on the job stream version | `db/effects.ts:19` | PROVEN | |
| A refused merge at a head hands that head over | `core/job-steps.ts:473-482` | PROVEN | |
| `sweepDecision` sweeps an earlier attempt's sandbox after 10 minutes | `core/sweep.ts:27`, `db/sweep.ts:18` | PROVEN | |
| `decideRelease` keeps only `turn_failed` sandboxes | `core/job-steps.ts:250-258` | PROVEN | |
| `failed` has one exit, to `merged`, and `decideStage` skips a move whose branch is an earlier attempt's | `core/stages.ts:51`, `:86` | PROVEN | |
| Projections run inside the append's transaction | `db/store.ts:131` | PROVEN | |
| `runTurn` dispatches `openPr` for a done turn without the reactor | `workflows/turn/run-turn.ts:21-23`, `db/dispatch.ts:44` | PROVEN | |
| `openPr` needs a turn id, and a turn's PR settles once | `workflows/pr/open-pr.ts:9-14`, `:35-36`, `db/pr.ts:196`, `db/dispatch.ts:90` | PROVEN | |
| `decideControl` makes no turn for a steer when the attempt has none | `core/job-steps.ts:397-398` | PROVEN | |
| `decidePr` and `decideEffects` each return a `factory` step ahead of a `world` or `human` one | `core/job-steps.ts:444-451`, `:501-529` | PROVEN | |
| `jobActions` takes a `MergeOffer`, and `BoardCard` omits its inputs | `core/board.ts:77`, `:98-110` | PROVEN | |
| `attentionOf` returns null for a job stopped after a done turn | `core/board.ts:136-149` | PROVEN | |
| `nudge` and `handback` have no producer, and `TASK_MAX` follows the `conflict` opener | `core/turns.ts:7`, `core/prompts.ts:13-22`, `events/factory.ts:60`, repo grep | PROVEN | |
| `collectChanges` sets `GIT_OBJECT_DIRECTORY` to the agent's `.git/objects` and runs `git add -A` | `driver/src/bin/changes.ts:70`, `:124` | PROVEN | |
| `DriverHost.install()` uploads the driver bundle | `driver/src/host.ts:127-135` | PROVEN | |
| `attempts.base_sha` is written only by `workspace.prepared`, so it lags after `base.refreshed` | `db/projections.ts:188-210` | PROVEN | |
| `RENDER_API_KEY` is on `factory-web`, and `@factory/sandbox` is a web dependency | `render.yaml:39`, `apps/web/package.json:15` | PROVEN | |
| Every server action must start with `await requireOwner()` | `tests/lint-boundary.test.ts` | PROVEN | |
| The `comment` grant is `pull_requests: write` and works on the demo installation | `github/src/app.ts:24`, P2-16's live check | PROVEN | |
| An `AbortSignal` does not kill a remote exec, and the first exec after a suspend succeeds | spike 02 S1 and its suspend runs, as the grounding quotes them | PROVEN | |
| A throwaway `GIT_OBJECT_DIRECTORY` with `GIT_ALTERNATE_OBJECT_DIRECTORIES` lets `git add -A` read the agent's objects and write none there | P3-2 spike: `git add -A` on a copy of a demo workspace touched 3 of the agent's object files (n=2). `lens.test.ts` fails the same way locally. When git writes an object the alternate already holds, it freshens the agent's copy (a utime) | FALSE | P3-2 builds a recipe that adds nothing (reconciliation) |
| The inspector's recipe (`read-tree <base>`, `git diff` of the work tree, untracked files read from disk) leaves the agent's `.git` unchanged | P3-2 spike: the fingerprint of every path, size, mode and mtime under `.git` and `find .git -newer <marker>` were unchanged after 10 reads (live, n=1) and 10 reads after a resume (n=2). `lens.test.ts` on a loose and a packed repository | PROVEN | P3-2 |
| The exec API accepts the inline inspector's size in one command | P3-2 spike: the 8 916 B command runs. A 64 KiB here-document runs, and a 256 KiB one is refused before it runs with `fork/exec /usr/bin/bash: argument list too long` (n=2). The command is one `bash -c` argument, so Linux's 128 KiB per-argument cap is the likely limit (inferred) | PROVEN | P3-2 |
| An exec on a suspended sandbox answers within 30 s | P3-2 spike: the first read of a suspended sandbox took 532 ms just after it suspended and 545 ms after 963 s suspended (n=1 each, from Oregon, read included) | PROVEN | P3-2. `wallMs` stays 30 s for large work trees |
| The cost of hashing the work tree is acceptable on the demo repo | P3-2 spike, demo workspace of 25 tracked files and 33 KB: `git add -A` 1 to 2 ms (n=2). The inspector's own run is 2 to 17 ms (n=33), and the `git diff` that hashes the work tree 2 to 4 ms. A warm read's wall time from a Workflow task in Oregon is 149 to 263 ms, median 187 ms (n=30), so the exec round trip dominates. Both counts are the shipped recipe's three runs (live 2, resume, resume after 16 minutes). Not measured on a large repository | PROVEN for the demo repo | revisit with the first large repository |
| `pull_requests: write` allows `PATCH state=closed` with the installation token | P3-5 spike (2026-11-30): the `comment` grant alone (`pull_requests: write`, no `contents`) closed throwaway PR #166 on the private demo repo. GitHub answered 200, and `closed_by` is the App's bot. The live check closed #169 the same way | PROVEN | P3-5 |
| `PATCH /pulls/{n}` takes no `sha` pin | GitHub's REST reference, "Update a pull request", read 2026-11-30: the body takes `title`, `body`, `state`, `base` and `maintainer_can_modify` only | PROVEN | P3-5. The close is read-first on the run's own read |
| GitHub refuses `PATCH state=closed` on a merged PR | Not observed. `FakeGitHub` answers it both ways | ASSUMED | Not relied on: a 422 spends the request, and a 200 carries `merged: true`, which `closePull` reads as `already_merged`. Either way attempt n + 1 does not start and `decideSettle` records the merge |
| A read of a sandbox past its window answers 404 or 410 | P3-5 live check (2026-11-30): an exec on a terminated sandbox fails with the SDK's `SandboxEndedError`, status 409, code `sandbox_not_running`, `sandboxStatus: "terminated"`, message "Failed to get connect token: sandbox … was terminated at …" | FALSE | P3-5: `hasEnded` in `@factory/sandbox` covers 404, 410 and an ended sandbox. The Lens and `isGone` use it |
| A sandbox exec runs as root, so the inspector can create a root-owned `GIT_DIR` | P3-2 spike: `id -u` is 0 in a job sandbox, with Node v24.22.1 and git 2.39.5 (n=4) | PROVEN | P3-2 |
| An intent that holds the `jobs` row lock can deadlock with a reactor fact that projects to `jobs` | reproduced on Postgres 17 in P3-1 (`intents.test.ts`, "both finish"): Postgres aborts one side with `40P01` | PROVEN | P3-1 test |
| Web is one always-on Node process, so an in-process single flight is enough | `render.yaml`, architecture §2 | PROVEN for today | revisit if web scales out |
| A killed `runCommand` leaves its command running in the sandbox | P3-10 live check on 6f2d8ee: `after-output-commit@seq3` killed the task after three stored lines, and the command still wrote all six lines to its own log file, which a later command read (n=1) | PROVEN | Not relied on for at-most-once: nothing runs the command again. P3-9's fix round reaps command survivors |
| A deploy of the Workflow service does not stop a task run already running | P3-10 live check on 6f2d8ee: a 60 s command's run started 10:16:44.1 on the old version, a new version was released at 10:16:45 and ready by 10:17:35, and the run completed `ok` at 10:17:46 with all 12 ticks, one attempt (n=1) | PROVEN | P3-10 |
| Render retries a killed `advanceJob` run with the same input, up to `RETRY.advanceJob.maxRetries` | P3-10 live check on 6f2d8ee: `after-close-comment` killed the run 4 times (10:18:31, :44, 10:19:03, :31), each with the crash point, and a later wake converged at 10:24 (n=1) | PROVEN | P3-10 |

## Operator decisions

Each has the default this contract builds and the alternative the operator can choose instead.

1. **Takeover before members.** Default: ship takeover for the one owner now, with `Principal`, `Role`, `can`, the driver and `by` as ids, and a two-principal test world. Members, invites and passkeys stay Phase 7. Alternative: pull a member role, an invite table and `enforceMember` into this stack, which adds about two PRs.
2. **A take over never cancels a running turn.** Default: the turn finishes, opens its PR, and the driver may interrupt it. Alternative: a take over interrupts at once.
3. **A take over waits for an open merge.** Default: refused `merging` until the merge has its result, with Stop offered. Alternative: none that keeps a merge and a hold apart without a cancel.
4. **The old attempt's PR on retry.** Default: close it with a "superseded" comment. If the close is refused, the retry is refused and the owner closes the PR. Alternative: leave it open with a comment and start attempt 2 anyway, which drops invariant 18.
5. **Spend.** Default: the $60 loop cap is per attempt, the job total is shown, and nothing checks the total. Alternative: keep the cap per job, so a costly attempt 1 makes attempt 2's PR always hand over.
6. **Failed sandboxes.** Default: every failed attempt's sandbox is kept 3 days, stops and closed PRs included. Alternative: only `turn_failed`, as today. A retried stopped job then has nothing to inspect.
7. **The watchdog.** Default: it stays retired, and the PRD is edited in P3-0. Alternative: bring back one nudge after a quiet period. It cancels a running tool call.
8. **A forgotten hold.** Default: no lease and no automatic hand back. The inbox shows `held_idle` after 4 hours. Alternative: a heartbeat lease that hands back when it expires.
9. **Command.** Default: the driver only, or anyone with the role on a failed job's kept sandbox. Never beside a live turn, 120 s, 256 KiB, at most once, as the agent uid. Alternative: allow it beside a turn, where the agent's tree races the command.
10. **Command edits at hand back.** Default: a hand back after commands starts a steer turn that pushes them, and the automatic merge waits for it. Alternative: hand back without a turn, and the edits wait in the tree for the next turn.
11. **Who reads Diff and Files.** Default: every principal, any time the sandbox exists, with no hold. Refresh is on demand only. Alternative: the driver only.
12. **The attempt cap.** Default: 5. Alternative: none.
13. **Stopped jobs in the inbox.** Default: a stopped job is a `failed` item until it is dismissed or retried, or until it is 7 days old (§4). Alternative: only jobs that failed on their own.
14. **Held jobs in the inbox.** Default: left out, except `held_idle`. Alternative: shown with a "driven by" chip.
15. **Dismiss.** Default: bound to the item's instance, so a new head or a new failure is a new item. Alternative: V1's timestamp rule.
16. **Settings in the activity log.** Default: deferred to the first editable setting in Phase 7.
17. **Retry from a live or waiting job.** Default: not offered. Stop first. Alternative: a Retry that stops and starts in one press.

## Risks

- **Synthesizer objection: the push of command edits needs a turn.** The synthesis brief says that when the driver's commands left working-tree changes, "the reactor's existing PR path pushes them (dispatch through `openPr`) before the pipeline resumes", with no turn implied. The code has no such path. `OpenPrInput` requires a `turn_id` (`apps/workflows/src/pr/open-pr.ts:9-14`). A turn's PR settles once: `loadPrHandoff` returns `settled` and `openPr` answers `already` (`open-pr.ts:35-36`, key `pr-opened:<turn_id>` at `packages/db/src/pr.ts:196`), and `revivePr` is blocked once the PR is opened (`retryBlock` answers `done`, `packages/db/src/dispatch.ts:90`). This contract keeps the decision's intent: no `handback` kind, a note is a steer, and command edits are pushed before the pipeline merges. It does so by making a hand back after commands always write a steer, whose turn's `openPr` pushes the tree (§3.4). The cost the brief did not state is one model turn per such hand back, and an agent that may alter the driver's edits. A push with no turn would need a second producer of `openPr`.
- **A Phase 2 deadlock, found while reading (inferred, not reproduced).** `recordControl`, `recordApproval` and `recordAnswer` lock the `jobs` row and then insert into the job stream (`intents.ts:85`). A reactor fact inserts first and then projects to `jobs` (`store.ts:117-131`). The two can wait on each other. Postgres aborts one with `40P01`, and `withRetries` retries only `VersionConflict` (`intents.ts:208-216`). Phase 3 adds five intents on this path. Tracked in #37. P3-1 reproduces it in a test and treats `40P01` as a conflict in `withRetries` and in the reactor's fenced appends.
- **A read is not free of writes.** The inline inspector creates and removes a temporary directory in the sandbox. It writes nothing under the workspace. If the P3-2 spike finds the agent's `.git` changed, the unit stops.
- **The inline script may be too large for one exec.** The size limit of an exec command is not documented. The P3-2 spike settles it first. The fallback is a read through a Workflow task, at the cost of seconds per click.
- **`Lens` cost.** Each read execs in a sandbox and `git add -A` hashes the tree. Refresh on demand bounds how often. P3-2 measures how long.
- **A refused close blocks a retry.** The job stays `failed` until the owner closes the old PR. The page says what to do. If the App cannot close PRs at all, P3-5's spike stops the unit.
- **A take over can be refused for minutes.** A merge effect in backoff holds `jobs.merging` for up to about 16 minutes. Stop is the way out, and the page says so.
- **A forgotten hold stalls a job.** Deliberate. The inbox reminds, and an owner can force a hand back.
- **The hand back turn may undo the driver's edits.** The steer tells the agent to keep them. The agent is not bound by it. The driver sees the result in the PR.
- **Commands lose output on a crash.** A killed task leaves `lost` and the chunks already stored. A retry could double a `git commit`.
- **A deploy window.** A build older than P3-1 reads `control-stop-a2:` rows and the new event types as unreadable for the seconds a deploy takes. P3-1 ships alone, before any writer.
- **`by` holds two vocabularies.** Stored facts carry logins, and new ones `user:<id>`. A reader that compares raw `by` strings across the boundary is wrong. `resolveActors` is the only one.
- **A held variant can drift from its decider.** `decideVerdict` and `decideHumanEffects` are parts of `decidePr` and `decideEffects`, composed and not copied. The held-fixture tests cover only the fixtures they have.
- **No rollback below P3-5 once a retry has run.** P3-5 adds `close_pr` to the strict `Effect` union, three kinds to `EffectResult`, and the causes `report`, `watchdog` and `reclaim` to `RetryRecord.failure.cause`, and writes them in the same PR. A P3-4 build parses every `effect.started` of a job stream before it filters by attempt, so a `close_pr` row makes the job unreadable for that build's reactor and feed. Recovery is a roll-forward. A deploy below P3-5 after any retry has run is unsupported.

## Implementation reconciliation

Before a PR closes, record each accepted deviation from the signatures above: what the contract said, what was built, why, its acceptance source (the PR's tests and live check, with the date), and why the invariants still hold. Record measured answers to the assumptions in Proven versus assumed here too, and update that table's row in the same PR.

**P3-1 (2026-11-29).**

- **Attempt 1 is never stamped.** §0 adds `control.requested.attempt` and `effect.started.job_attempt` and says a missing attempt is 1. It does not say whether a writer stamps attempt 1. Built: `attemptIfLater(n)` in `events/factory.ts` is the inverse of `attemptOf`. It returns `undefined` for attempt 1, so `recordControl` and `startEffect` write the attempt only from attempt 2 on. Why: readers first. A web or Workflow instance on a build older than P3-1 parses every row P3-1 writes, because no row P3-1 can write in production carries a new field. Attempt 2 cannot start before P3-5. Acceptance: `registry.test.ts` "a writer stamps no attempt on attempt 1", `intents.test.ts` (attempt 1's stop payload has no `attempt`, attempt 2's has `attempt: 2`), and the live check's stop. Invariant 16 holds: `attemptOf` reads an unstamped row as attempt 1.
- **The `keep_until` projection lands in P3-1, not P3-5.** P3-5's file list names "the `keep_until` projection". Built in P3-1: the `attempt.started` case of the attempts projection writes `attempts.keep_until` on attempt `retry.of` from `retry.keepSandboxUntil`. Why: it reads only the schema P3-1 ships, and `sandboxOwners` now returns `keepUntil`, which needs a column that something fills. Acceptance: `projections.test.ts` "attempt.started applies ATTEMPT_RESET and keeps the earlier attempt's sandbox window" and the rebuild test. Invariant 28 holds: only the sweeper releases an earlier attempt's sandbox.
- **`openAttempt` is complete in P3-1.** §0 shows a stub. Built: the whole function, including attempt n + 1 (`attempt.started { retry }`, `moveStage(failed → queued, retryMoveId)` on the new branch, `wakeJob`, one transaction). It throws when attempt 1 carries a retry record or a later attempt lacks one, and when the move does not apply, so nothing commits. `claimJob` calls it for attempt 1. P3-5 adds the only production caller, `recordJobFact(attempt_opened)`, and its job-stream fence. Tests open attempt 2 through `packages/db/src/retry-fixture.ts`, which is test-only.
- **`ATTEMPT_RESET` holds today's columns.** `driver`, `driverSince`, `driverActiveAt`, `dismissedItem` and `retry` do not exist yet. Each joins `ATTEMPT_RESET` in the PR that adds it, and `projections.test.ts` "every jobs column is in ATTEMPT_RESET or JOB_WIDE" fails until it does.
- **Schemas that the new specs need land as schemas only.** `core/retry.ts` holds `NOTE_MAX`, `MAX_ATTEMPTS` and `RetryRecord` (`by` is `z.string().min(1).max(100)`, the event catalog's `name`, because core may not import events). `core/commands.ts` holds `COMMAND_LIMITS` and `CommandId`. `core/inbox.ts` holds `ItemKey`. Their functions arrive with P3-5, P3-9 and P3-7.
- **The deadlock (#37) is fixed as Risks says.** `isDeadlock` in `db/store.ts` matches `40P01` anywhere in an error's cause chain. `withRetries` (every intent), `recordJobFact`, `startEffect` and `appendKeyed` (`finishEffect`, `failEffect`) treat it as a `VersionConflict`: an intent retries, a fenced reactor append answers `conflict` and the reactor reloads. These are the writers that append to the job stream and then lock the `jobs` row. `moveStage`, `requestTurn` and the attempt-stream writers lock in the intents' order or do not contend on the job stream. Acceptance: `intents.test.ts` "an intent that holds the jobs row lock and a reactor fact that projects to jobs both finish", which a `pg_sleep` trigger on `merge.decided` makes deterministic. It fails with `deadlock detected` before the fix.
- **`db:rebuild --check` runs against production, not a copy.** The P3-1 entry says to run `db:rebuild` against a copy of the production database. The production Postgres has an empty IP allow list, so no copy can be dumped from outside Render, and changing the allow list is an operator setting. Built: `checkRebuild` replays the log into temporary tables that shadow `jobs`, `turns`, `attempts` and `merges` for one repeatable-read transaction, then compares every stored `jobs` and `attempts` row with its replayed row and names the columns that differ. It writes no stored table and takes no lock that blocks a writer, so a one-off job on `factory-web` runs it against production. Acceptance: `projections.test.ts` "db:rebuild equals the live projection with an attempt 2 in the log", which also shows a drifted stored row is reported with its column.
- **Live check (2026-11-29).** `factory-web` and `factory-workflows` ran this branch (7557611, then 7b88ad8, then bb6e835 for the web's check script) and returned to main at bef2c1c. A stop through `smokeControl` (the same `submitIntent` call the page's Stop makes) wrote `control-stop:<job>` with no `attempt` in its payload, the turn ended `cancelled` and the job moved to `failed` with cause `stop`. `auditTurn` passed on a fresh `smokeTurn` (10 lines in the file and the stream, no failures). `db:rebuild --check` on production replayed 10 365 events: 221 of 221 `attempts` rows and 217 of 221 `jobs` rows equal. The 4 others differ only in `pr_mergeable`: their last `pr.observed` predates migration 0021, which added the column with no backfill. That drift is older than P3-1 and is tracked in #40. The page's Stop button and signed-in screenshots were not taken: the browser the agent drives is not signed in to GitHub, so only the sign-in page was captured. Migration 0024 is applied in production by the branch deploy. Main's migrator skips it, and P3-1's merge finds it applied.
- **The web timeline reads the eight new types as no-ops.** `foldFeed`'s switch is exhaustive, so it needs a case for each. Each later PR replaces its no-op with its row. Nothing in the UI changes.

**P3-2 (2026-11-30).**

- **The spike's stop condition fired for the assumed recipe, and the inspector uses another one.** §6.3 has the inspector run `read-tree <base>` and `git add -A` with a throwaway object directory and the workspace's as an alternate. That changes the agent's `.git`. When git writes an object that an alternate already holds, it does not write a copy. It freshens the agent's file with a utime. `git add -A` on a fresh index writes every blob it hashes, so each read touches every unchanged file's object. The spike measured this on a copy of a demo workspace (`freshened=3`), and `lens.test.ts` "the agent's .git is byte-identical after diff, tree and file" fails with it. A first fix used `add --intent-to-add` for untracked files. The first live spike run caught that too. `add -N` writes the empty blob, the demo repository's pack holds one, and git freshened the pack. `lens.test.ts` now has a packed-repository case that fails on that version. Built: the inspector writes no object at all. It runs `read-tree <base>` into its own index, then `git diff --raw` and `git diff -p` of the work tree against that index. Git hashes the work tree in memory there. It lists untracked files with `ls-files --others --exclude-standard` and builds their "new file" hunks from the bytes it reads as the agent uid. The throwaway object directory and the alternate stay, as a guard. Acceptance: `lens.test.ts` (loose and packed repositories, and "diff includes untracked files and equals git diff of a throwaway clone"), and the spike's second live run and both resume runs, where the `.git` fingerprint and `find .git -newer` were unchanged. The contract names a read through a Workflow task as the fallback. It is not needed, because the agent's `.git` does not change. The operator can still choose it. Invariant 25 holds, and the read writes nothing under the workspace. The unit continued past a hard stop. The root (the orchestrator) accepted the `read-tree` and `git diff` redesign in place of the stop, pending the operator's ratification.
- **The inspector's entry and the bundle sha.** The inspector's code is `driver/src/bin/lens.ts`. Its entry is `bin/lens-main.ts`, so tests import the code without running it. `build:driver` writes `lens.mjs`, minified, beside the driver bundle. `lens.mjs` is not part of the driver bundle's sha12, so a Lens change does not reinstall the driver in every sandbox.
- **The command and the reply.** The command is `node --input-type=module - '<request json>' <<'LENS_<sha12>'`. Node reads stdin as CommonJS without `--input-type=module`. The request JSON carries the verb, the workspace, the base, the path and the limits, as one shell-quoted argument. The inspector answers one line of JSON with every non-ASCII character escaped, so neither the transport's decoding nor a chunk boundary can split a character. `LocalSandboxApi` decodes latin1, and `driver/lens.test.ts`'s Unicode case fails without the escaping. The reply also carries the inspector's own timings, which `createLens` passes to `onTimings` and otherwise drops.
- **`createLens(api, { clock, script, limits?, onTimings? })`.** `script` is a loader that `createLens` calls on its first read. §6.2 takes no script. A default that reads `../dist` through `import.meta.url` breaks the web build, because Turbopack tries to resolve that URL as a module. Web finds `packages/driver/dist` from its working directory (`lensDist` in `apps/web/src/services.ts`). `bun run build:web` now runs `build:driver` first. `render.yaml` is unchanged, since its build command already calls `build:web`. The Workflow side reads `DRIVER_DIST`, exported from `host.ts`. `@factory/driver` is a new web dependency and is in `transpilePackages`.
- **`lensSlotOf(db, job, attempt?)`** is in `db/attempts.ts`. It returns `{ attempt, sandboxId, workspace, base }`, or null while the attempt has no sandbox, workspace or base. The route answers `{ attempt, ...LensResult }`. Its logic is `apps/web/src/lens/route.ts`, with its dependencies passed in so it is tested without Next. The route file only wires them up. A request with no owner session never reaches the handler. The proxy answers 401 "Sign in as the owner." first.
- **The single flight's key** is the sandbox id, the base, the kind, the revision and the path, not the job and attempt. A `base.refreshed` makes a new key, so a stale diff is not served for 2 s after a conflict turn.
- **`scrubText`'s `NAME=value` rule** matches upper-case names with no space around `=`, the shell and env form. A rule on any name would redact `const apiKey = getKey()` in every diff. `lineChars` is `DISPLAY_LINE_MAX` in `sanitize.ts`, which `sanitizeDisplay` applies to every string.
- **Tree views.** `tree work` lists the base index plus untracked files. A work-tree entry's size is its `lstat` size, and a deleted entry's size is null. `tree base` sizes come from git. A gitlink is left out of both views and out of the diff.
- **`LENS_LIMITS.wallMs` stays 30 s.** The first read of a suspended sandbox took 532 ms when the sandbox had just suspended and 545 ms after it had been suspended for 963 s (n=1 each, from a Workflow task in Oregon, the read included). Warm reads with the shipped recipe take 149 to 263 ms, median 187 ms (n=30). The superseded `add -N` run is left out of that count. It reached 338 ms. Resume is not what bounds a read, so 30 s stays as the cap for hashing a large work tree, which is not measured.
- **The spike task has five phases.** `live` measures reads, the size probe and the `add -A` cost on a copy. `resume` waits for Render to suspend the sandbox, optionally keeps it suspended for `suspendedForMinutes`, then times the first read. `check` plants a hostile file as the agent and compares the Lens diff with `git diff` taken by hand on a copy. `during` waits for a running turn and reads beside it. `hostile`, from the fix round, plants a PEM key, a mode 000 file and a nested repository as the agent's files, reads the diff and the tree beside them, and removes them.
- **Live check (2026-11-30).** `factory-workflows` ran this branch (b94f7b7, ed23a3a, 3dd8bae, 1fe5f9f, edd848d) and `factory-web` ran 1beae4a. Both returned to main at 434f1c1. The spike ran on smoke jobs of the demo repository. Beside a running turn, 24 Lens diffs and 5 pairs of a hand `git diff` and a Lens diff taken within 0.5 s of each other ran, and every pair was equal, two of them with 9 changed files. `auditTurn` passed for that turn (25 lines in the file and the stream). On factory-web, a one-off job ran `apps/web/scripts/lens-check.ts`, which calls the route's handler with the web's own services and answers the owner check yes. Diff, tree and file answered 200 in 177 to 367 ms, and `../../etc/passwd` answered 400. A file planted as the agent with ANSI colour, U+202E, `<script>` and a token in `LLM_TOKEN_PATTERN`'s shape came back as `red admin⟦U+202E⟧gnp.exe <script>alert(1)</script> [redacted]` in both the diff and the file view. That diff equals `git diff` taken by hand. A request to the deployed route with no session answers 401. The route was not called with the owner's browser session. The browser the agent drives is not signed in to GitHub, as in P3-1, so the route through a browser waits for that operator prerequisite. Ten reads, and the ten after each resume, left the agent's `.git` fingerprint and `find .git -newer` unchanged.
- **Receipts, corrected.** The full suite of the first round had one failure: `driver.test.ts` "an agent that floods the log ends the turn at the line cap", a known timing flake in a file this PR does not touch (1779 pass, 1 fail). The warm-read figures above count the shipped recipe only.
- **Fix round (independent verdict on 7d99795).** Each fix has a test that fails on 7d99795 or on the commit before it.
  - **Root touches nothing the agent can write.** At 7d99795 root opened `work/patch` for writing in a directory the agent owned, so a planted symlink let the agent overwrite any root-writable file. The inspector's mkdtemp is now root-owned and mode 0711, so the agent can neither list nor write it. `HEAD`, `config`, `refs` and `objects` are root's. The agent uid owns one directory, `index.d`, which root creates and chowns while the parent is still 0700. Git writes its index and lock there and nowhere else. The patch comes back through a pipe. On cleanup the agent empties `index.d` and root removes it with rmdir, which follows no link. A 0700 scratch directory, as first asked, would stop the agent-uid git from reading `GIT_DIR`, so the parent is 0711. The throwaway object directory is now root's and read-only: a write there fails the read instead of landing anywhere. `driver/bin/lens-contained.test.ts` runs the inspector as root with git as a non-root uid in `node:24-bookworm-slim`. An agent process plants `patch`, `index`, `objects` and directory links into every scratch directory it can reach. On 7d99795 the root-only mode 600 victim file was overwritten with `git diff` output. Now it is unchanged, and the agent's `.git` and `/tmp` are as they were.
  - **One bad path does not blank the Diff.** `DiffFile` gains `notices: { reason: "type_changed" | "not_a_file" | "unreadable" | "cut"; detail }[]`, and `TreeEntry.kind` gains `"dir"`. A file that became a symlink keys its two patch blocks by the header path and shows both. An untracked nested repository (`vendor/lib/`) is `not_a_file` in the diff and a `dir` in the tree. An untracked file the agent uid cannot read, stat or find is `unreadable`. `git diff` stops at the first tracked path it cannot hash, such as a file at mode 000 or a FIFO in a file's place. The inspector then asks an agent-uid probe which tracked paths are unreadable, runs `git diff` again without them, and lists them as `modified` with `unreadable`, because it cannot know whether they changed. A file cut by `fileDiffBytes` or by the patch cap says so in a `cut` notice. The patch is read through a pipe capped at `diffBytes`, so a huge change no longer lands in `/tmp`, and the files that fit still show.
  - **Secrets across lines.** `scrubText` ran on each hunk line, so a PEM block kept its body. `createLens` now sanitizes each line, then scrubs a file's lines as one text (`scrubLines`). A match across lines becomes one `[redacted]` per line, so each line keeps its kind and the file view keeps its line numbers. An unterminated OSC sequence no longer swallows the lines after it. The gaps the verdict listed and no test asserts, such as `Authorization: Bearer`, lower-case `api_key=`, JSON `"API_TOKEN": "…"`, `sk-proj-`, `rnd_` and Unicode tag characters, are not in this PR (issue #44).
  - **`head` runs with `PATH` only**, like git, so no root environment is readable through the agent-uid process's `/proc/<pid>/environ`.
  - **Invariant 25 holds by lint.** `apps/web` may import nothing from `@factory/sandbox` outside `apps/web/src/services.ts`, which alone holds `renderSandboxApi` to build the Lens. Web may not import `@factory/sandbox` or `@factory/driver` dynamically or through `require`, and may not reach `packages/` by a relative path. `tests/lint-boundary.test.ts` holds a case for each.
  - **Live re-check (2026-11-30).** Both services ran 3cd0b22 and returned to main at 434f1c1. `live`: 11 reads ok in 149 to 210 ms, a 12 372 B script, and the `.git` fingerprint and `find .git -newer` unchanged. `check`: the Lens diff equals a hand `git diff`, and the planted file comes back marked and redacted. `hostile`: the mode 000 file is `unreadable`, which root alone could have read, so `head` ran as the agent uid. The PEM key is `[redacted]` on all four lines. The nested repository is `not_a_file` in the diff and a `dir` in the tree. The other files still show, `.git` is unchanged, and no scratch directory is left. `during`, on a second smoke job: 157 diffs beside a running turn, all ok, and 32 of 32 hand and Lens pairs equal, with up to 9 files.
  - **Open.** A hostile agent that races on `/tmp` can plant a link in `index.d`, or rewrite the index between two git runs, because git writes the index as the agent uid. That fails the agent's own reads, which then answer `unreachable`, and it could make the Diff hide a change. It cannot make root write. The PR on GitHub stays the record of what changed. Issue #43.

**P3-3 (2026-11-30).**

- **Three tabs, not five.** §8 lists Timeline, Diff, Files, Command and Activity. P3-3 ships Timeline, Diff and Files. Command arrives with P3-9 and Activity with P3-4, each in its own PR. The open tab is in the URL as `?tab=diff` or `?tab=files`, so a link opens it. The timeline follows new rows to the bottom only while its tab is open. Opening it again returns the reader to their place, or to the bottom when they were following.
- **A tab reads when it mounts, and it mounts only while open.** `JobTabs` renders `DiffTab` and `FilesTab` only for their own tab, so leaving a tab drops its view and opening it again reads again. That is §6.3's "a tab reads when it opens". The route's 2 s cache absorbs quick toggles. `useLensRead(url, presses)` in `apps/web/src/lens/client.ts` reads on mount, on a new URL (a chosen file or revision) and on a Refresh press. It has no timer, and it takes nothing from the feed. Refresh in Files reads the tree and the open file again.
- **Files the entry does not name.** `apps/web/src/lens/client.ts` holds the wire types and the read hook. `components/job/lens-view.tsx` holds the states every tab shares: one table maps each refusal to its text and to whether Refresh or the PR link is offered. `components/job/job-tab.ts` parses `?tab=` for the server page, because a function exported from a `"use client"` module cannot be called on the server. The component tests use `@happy-dom/global-registrator` and `@testing-library/react`, new web dev dependencies, through `components/job/test-dom.ts`.
- **No attempt picker.** The tabs read the current attempt. Earlier attempts' sandboxes become readable from the page when P3-6 adds the Attempts list.
- **A lint rule holds §6.4's "never uses `dangerouslySetInnerHTML`".** `eslint.config.js` refuses the attribute anywhere in `apps/web/src`. `tests/lint-boundary.test.ts` "apps/web may not render raw HTML" fails without the rule. `diff.test.tsx` "sandbox text is rendered as text children under the untrusted label" fails when a diff line is rendered as HTML.
- **Live check (2026-11-30).** `factory-web` ran 28ecfd9 and returned to main at 434f1c1. `factory-workflows` stayed on main. On the deployed branch, the job page without a session answered 307 to `/sign-in`, the Lens route answered 401, and a one-off job running `lens-check.ts` read a smoke job's sandbox with 200 for diff, both trees and a file, and 400 for `../../etc/passwd`. The browser the agent drives is not signed in to GitHub, so the page itself was checked from `next dev` of this branch on the owner's machine. A local Postgres held a test owner session and an attempts row that points at that smoke job's real sandbox, so the route handler, `createLens` and the Render sandbox API were the deployed ones in all but the host. The Diff tab showed the agent's two files. An open Diff tab read once at 00:20:58 UTC and never again. Render reported the sandbox `suspended` at 00:36:17, 15 minutes after that read, and still `suspended` at 00:41:51 with the tab open for 21 minutes. Refresh then woke it and answered in 7.5 s, measured in the browser from the owner's machine (n=1). A follow-up turn appended a line to `LENS_P33.md`. The tab did not change until Refresh, which then showed the line. Files listed 41 entries with the two changed ones marked, read `README.md` from the work tree (21 lines) and from the base (19 lines). A sandbox id that Render does not know answered `expired`. The screenshots and the recording are labelled local.
- **Rebased onto the merged P3-2 (2026-11-30).** P3-3 was built on P3-2 at 7d99795 and rebased onto main at 01e546b. The one conflict was `eslint.config.js`, where both PRs changed the `apps/web/src` rule block. The block now holds P3-2's `WEB_DYNAMIC` selectors beside P3-3's `dangerouslySetInnerHTML` selector, and `auth.ts` keeps P3-2's own block.
- **The Diff tab shows each file's notices.** P3-2's fix round added `DiffFile.notices` (`type_changed`, `not_a_file`, `unreadable`, `cut`). Each notice shows as a badge in the file's header and as a line above its hunks, with its sandbox-written detail as text inside the untrusted region. A file with notices and no hunks shows only its notices, not "No text changes to show." `diff.test.tsx` "a file's notices show beside its hunks, and a file with only notices does not claim it has no text changes" fails without the change. The review screenshot `review-07-diff-notices-local-ui.png` reads the hostile-spike sandbox from P3-2's live re-check through local `next dev`. That sandbox no longer holds the planted files, so the browser adds four files to the real answer: the spike receipt's `unreadable` and `not_a_file` files, and a `type_changed` and a `cut` file that use the inspector's own detail text. The screenshot is labelled local.

**P3-4 (2026-11-30).**

- **`recordIntent(db, by, job, intent)` takes the `ActorId`.** §1 names only `submitIntent(db, tasks, me, job, intent)`. Built: `submitIntent` takes the `Principal` and passes `me.actor`. `recordIntent` takes the `ActorId` itself, because the reactor's stop of a closed PR has no principal and passes `FACTORY_ACTOR`, the `factory` it wrote before. Acceptance: `intents.test.ts` "in a two-principal world a member's intent writes user:<member id>". Invariant 19 holds: `recordIntent` stays the one writer.
- **`submitIntent` does not check `can`.** Every intent that exists today is open to both roles, so the check would refuse nothing. `jobActions(state, me)` (P3-6) is the permission function the contract names, and it takes the role. The Lens route does check `can(me.role, "read_sandbox")` and answers 403. That branch has no role to refuse until Phase 7.
- **Ops tasks act as the bound owner.** `ownerPrincipal(db)` in `db/actors.ts` returns the user bound in `owner_binding` as a `Principal`. `smokeTurn`, `smokeControl` and `smokeAnswer` use it, so a live check writes `user:<owner id>` the way the page does, and an ops task refuses to run before the owner's first sign-in. Before, they wrote the free string `ops`. Stored `ops` facts read as legacy logins.
- **`resolveActors` lives in `db/actors.ts`, beside `ownerPrincipal`.** §5 puts it in `db/activity.ts`. It maps `user:<id>` to the user's GitHub login, and leaves a legacy login, `factory` and an unknown user id as written.
- **The activity fold carries no job.** §5's `Activity` has `job`. Built: `activityOf(facts)` folds `{ key, at, source, event }`, because the job page folds one job's feed. `listActivity` returns `JobActivity`, the `Activity` plus `job` and the job's `title` from a join on `jobs`. `Activity.attempt` is `null` for `answer.recorded`, `pr_retry.requested` and `command.requested`, which name their attempt only through a turn or question id. `revert.retry_requested` reads it from its merge id.
- **The ACTIVITY test lives in `db/activity.test.ts`.** `events` may not import `db`, where `OWNERS` is. `OWNERS` is exported for the test. Acceptance: the test fails when the `command.requested` row is removed.
- **The partial index and the query share one literal list.** `HUMAN_TYPE_LIST` in `db/schema.ts` is `HUMAN_TYPES` as SQL literals. Postgres uses a partial index only when it can prove that the query's condition implies the index's, and a bound parameter defeats that proof. Migration `0025_activity_index` is `create index events_activity on events (seq) where type in (...)`. Acceptance: `db/activity.test.ts` explains the query with `enable_seqscan = off` and finds `events_activity`.
- **`FeedEvent` carries `source`.** `job.claimed`'s actor is the events column (§5), and the job feed did not carry it. The field is additive.
- **The page names actors through `ActorNamesProvider`.** The dashboard layout provides the signed-in principal's name. `/activity` and the job page add `resolveActors` over their own actors. The timeline's control, answer and notice rows render `<Who actor>` instead of the raw `by`. A user id that no page resolved reads as "Someone".
- **`/activity` updates live.** §5 does not say how. Built: `/api/activity/stream` sends the newest human fact's seq when it changes, and the page calls `router.refresh()`. `liveStream` is the board stream's loop, extracted so both streams share it. The job page needs no new stream: `foldFeed` folds `activityOf` over the feed it already follows.
- **The job's activity was a section until P3-3's tabs landed, and is now the Activity tab.** The contract names the job page's Activity tab. This branch had no tabs before #42, so `components/activity/job-activity.tsx` rendered the newest five rows and "Show all" as a section. The integration with main made it a `JOB_TABS` entry that lists every row, newest first (P3-10, Integration).
- **The Lens route takes the principal from the request headers.** `requirePrincipal()` redirects to the sign-in page, which a JSON route must not do. `principalFrom(headers)` returns the principal or null, and the route answers 401 for null.
- **Live check (2026-11-30).** `factory-web` and `factory-workflows` ran 7e47a83 and returned to main at 01e546b. Migration 0025 is applied in production by the branch deploy, and main's migrator skips it. `smokeTurn` filed `dashboard:9feed9e3-ee1f-4bfb-a0ae-53a076b0ab34`, whose turn asked a question. `smokeAnswer` answered it, and `smokeControl` steered, interrupted and stopped it. Each wrote `user:7zD7…` in `by`, and `job.claimed`'s source is the same id. A one-off job on `factory-web` ran `apps/web/scripts/activity-check.ts`, which calls `listActivity`, `resolveActors` and `loadJobView` with the web's services. `/activity` listed stopped, interrupted, steered, answered and filed, newest first, each by `ski043`, with Phase 2 rows by `ops` as written. The job's fold listed the same five rows. Without a session, `/activity` redirects to the sign-in page and `/api/activity/stream` answers 401. The signed-in page was not opened in production, because the agent's browser is not signed in to GitHub. The screenshots and the video come from a local `next dev` against a local Postgres with a test owner session.

**P3-5 (2026-11-30).**

- **The spike passed, so no fallback applies.** `spikeClose` ran from `factory-workflows` at 42bafb1 on throwaway demo PR #166. The `comment` grant alone, `pull_requests: write` with no `contents`, closed the PR on the private demo repository. `PATCH /pulls/166 state=closed` answered 200, and GitHub shows `closed_by` the App's bot. The marker comment posted first. A replay answered `already_closed` and wrote nothing. A close pinned to a stale head answered `head_moved` and wrote nothing. GitHub's REST reference lists no `sha` on that endpoint. Invariant 18 holds as written.
- **`closePull` acts on the run's own read.** §2 has `closePull(call, repo, effect, botLogin)` read the PR first. Built: `closePull(call, repo, pr, read, comment, botLogin, hooks)` takes the read the run took moments before, as `mergePr` takes `gate.observed`. Why: the run's GitHub budget is 8 GETs, a full observe costs 7, and a close with its own read costs 2 more, so no run could ever afford the close. Without its own read, the close costs one GET, the comment list. The comment marker and body come from the caller, so the spike and the effect share the function. A replay after a crash is a fresh run, which reads the PR before it performs the close again. Acceptance: `workflows/job/retry.test.ts`, every case.
- **`decideRetry` alone performs a `close_pr`.** `decideEffects` skips the op, because it would perform an open effect with no current read. `decideRetry` re-performs an in-flight close whose run died, on this run's read, once the lease ends. Acceptance: `job-steps.test.ts` "a close whose run died is performed again only by decideRetry".
- **The close's result kinds.** §2 lists `closed | already_closed | merged | refused | blocked`. Built: `closed { commentId }`, `already_closed`, `already_merged` and `refused`. `merged` already means the factory's merge and requires its sha and method, which a close does not know. A GitHub refusal becomes `refused` with GitHub's message, as for every effect but the two merges, so `blocked` is unused. Row 7 maps `refused` to `close_refused` and a close that gave up to `close_failed`.
- **A human merge in the seconds before the close.** The kill matrix says `close_pr` reads `merged`. That holds when the merge lands before the run's read: `decideSettle` records it and the close never runs. A merge between that read and the PATCH meets GitHub, whose answer to `PATCH state=closed` on a merged PR is not observed. A 422 spends the request (`close_refused`). A 200 carries `merged: true`, which `closePull` reads as `already_merged`. In both cases attempt n + 1 does not start, and the next run's `decideSettle` moves the job to `merged`. Acceptance: `retry.test.ts` "a human merge of the old PR in the seconds before the close, with the PATCH refused" and "ignored". The second case fails without the `merged` check (`/tmp/swarm-p3-5/red-close-ignores-merged.txt` on the owner's machine).
- **The superseded comment has its own marker.** `supersededMarker(job)` in `github/comments.ts`. The job's status comment keeps `jobCommentMarker`, so the close does not overwrite the "stopped" or handover comment.
- **What `JobProgress` gained.** `job.key` (for the earlier attempt's branch), `attempt.retryRecord` (what `attempt.started` carried), `retry` (the open request), `spend.jobUsd`, `policy.keptSandboxMs`, `pr.url` and `TurnView.outcome`. `loadJobProgress` takes its optional limits as one `ProgressPolicy` object. `retryRecordOf(p, closedBy)` takes no `now`: the failure time and the kept window derive from `stageAt`.
- **The kept window is a setting.** `keptSandboxMs(env)` reads `FACTORY_KEPT_SANDBOX_MS` beside `FACTORY_JOB_SPEND_CAP_USD`. It sets both `decideRelease`'s wait and `RetryRecord.keepSandboxUntil`. The reactor tests whose subject is the stop ladder run with a window of 0, so they still see the release.
- **The intent's checks and refusals.** `recordIntent(retry_job)` locks the `jobs` row and refuses in this order: `stale_attempt { attempt }`, `not_failed { stage }`, `too_many_attempts`, `retry_open { note }`. A stale tab after attempt 2 started sees `stale_attempt` first, as the kill matrix says. The key `retry-job:<job>#<from>:<request_id>` makes a double click answer ok. `jobActions` gains `retryJob` in P3-6, as the P3-4 entry recorded for the other intents. `jobs.retry` is `{ requestId, from, note, by }` (migration 0026).
- **The prompt.** `composeStartPrompt` cuts the task so the whole prompt fits `PROMPT_MAX` (15 000) in core, which the fix round below renamed from `START_PROMPT_MAX`. `registry.test.ts` asserts that is at most `TASK_MAX`. The note goes through `untrusted()` and `quote()`, so `<<<` is defused. Later turns repeat the retry block cut to 1 500 characters, so a steer at its limits still fits.
- **The tests live in two new files.** `db/retry.test.ts` holds the intent, fold, `recordJobFact` and slot cases. `workflows/job/retry.test.ts` holds the reactor cases against `FakeGitHub`, which gained `PATCH /pulls/{n}`. The sweep with a recorded `keep_until` is P3-1's `sweep.test.ts` and `projections.test.ts`.
- **A deploy window.** `Effect` and `EffectResult` are strict unions. A web or Workflow instance on a build older than this PR reads a `close_pr` row as unreadable for the seconds a deploy takes. P3-5 ships both services together.
- **Attribution after a crash inside the close.** A run killed after the PATCH and before `effect.finished` replays the close, which then answers `already_closed`, so the record says `closedBy: "human"` for a PR the factory closed. Only the label is wrong.
- **A swept sandbox is `expired`.** The P3-2 Lens and the driver host's `isGone` treated only a 404 or 410 as gone. The live check found that the SDK answers an exec on a terminated sandbox with a 409 `SandboxEndedError`, so attempt 1's Diff answered `unreachable` after the sweep. `hasEnded` in `@factory/sandbox` reads the error's `sandboxStatus` too. Acceptance: `driver/lens.test.ts` gained the SDK's error for a swept sandbox, which fails without `hasEnded` (`/tmp/swarm-p3-5/red-lens-terminated.txt`), and the live re-check below. `isGone` gets the same answer for `start` and `follow`. The stop ladder's `deliver_control` asked `classify`, which still read only a 404 or 410 as gone, so this PR's first round did not change a stop on a terminated sandbox. The fix round below makes `classify` ask `hasEnded`.
- **Bugbot.** Three findings are fixed. An agent-reported failure now gives a retry record: every cause `STAGE_TRANSITIONS` can move to `failed` is a `FAILURE_CAUSE`, and a test asserts it. CI-fix, conflict and review prompts carry the retry without the note, because a CI-fix prompt at its limits reached 15 794 characters, over `TASK_MAX`. `spikeClose` skips its replay after a refusal. Two findings read the cost of a close as 2 GETs and the wait on a past `nextAt`, both from d44e279, and are stale since 07e8a4b. The 422 on a racing merge stays `close_refused`, for the reason above.
- **Live check (2026-11-30).** `factory-workflows` ran 1d66c49 with `FACTORY_KEPT_SANDBOX_MS=600000`, which the root allowed for the check only. `factory-web` ran 1d66c49, then 872cfb2 for the expired re-check. Both returned to main at 01e546b: workflows version `wfv-dc6eq9p7lnhs73euapog` (01e546b, default) and web deploy `dep-dc6eql95efls738kk2ug` (01e546b, live). The env var was deleted (the API answered 204), and the service's env var keys afterwards are `BUN_VERSION`, `DATABASE_URL`, `FACTORY_ENCRYPTION_KEY`, `FACTORY_PUBLIC_URL` and `RENDER_API_KEY`. Migration 0026 is applied in production by the branch deploy, and main's migrator skips it. Two smoke jobs filed first auto-merged (demo #167 and #168), because production autonomy is `auto`. The next two asked the agent for a not-confident assessment, so their PRs were handed over and stayed open.
  - Job C (`dashboard:4e67c562…`): `smokeTurn` opened #169, and `smokeControl` stopped it. `smokeRetry` recorded the request with a note. In one reactor run the `close_pr` effect upserted the "Superseded by attempt 2" comment and closed #169. GitHub shows `closed_by` the App's bot. The run then committed `attempt.started` on `attempt:<job>#2`, the move `failed → queued` with cause `retry`, and attempt 2's start turn. The record says `of: 1`, `failure.cause: stop`, `pr: { number: 169, closedBy: factory }`, the note and attempt 1's spend. The turn's prompt is the task, then "This is attempt 2 of this job. Attempt 1 ended because the owner stopped it", the closed PR, the quoted note and "Start fresh from main on branch factory/d-v7kpntem-a2". Attempt 2 ran in a new sandbox, followed the note (`notes/p3-5-retry-C2.txt`) and opened #171 on `factory/d-v7kpntem-a2`. `auditTurn` passed for both attempts' turns (18 and 27 lines in the file and the stream). The prompt was read from `turn.requested`, not from `input.json` in the sandbox.
  - The kept window: `attempts.keep_until` on attempt 1 is `stageAt` + 10 minutes (03:01:14). The sandbox was `running` 8 minutes after the retry, and the sweep at 03:10 terminated it (`terminatedAt` 03:10:16). Through the Lens route's handler on `factory-web`, attempt 1's Diff answered 200 inside the window (02:54) and, after the sweep, `unreachable` on 1d66c49 and `expired` on 872cfb2. Attempt 2's Diff answered 200.
  - Job D (`dashboard:8dd1cf3a…`): after the stop, `gh` pushed a commit to `factory/d-6q4wld7q`. `smokeRetry` was refused `pr_not_owned` ("#170 has commits the factory did not push (head d3fe4df)"), the job stayed `failed` with `jobs.retry` cleared, and #170 stayed open. After `gh pr close 170`, a second `smokeRetry` started attempt 2 with `closedBy: human`, and it opened #172.
  - Both attempt-2 jobs were then stopped. Their stop keys are `control-stop-a2:<job>`, and each moved `failed` with `stop:<job>#2`. #171 and #172 were closed by hand afterwards.

**P3-5 fix round (2026-11-30).** The verdict found one MEDIUM and six LOW findings. Four are fixed. Each fix has a test that fails without it, with the red output under `/tmp/swarm-p3-5-fix/` on the owner's machine.

- **A retry beside a dead push reads the PR (F1).** `decideSettle` read no PR while the last turn's push was `dispatched`, and `decideRetry` row 3 waited for that read. On a failed job nobody revives the push, so a push that died unsettled beside a recorded PR left the request open, the reactor waiting out the kept sandbox, and every further press refused `retry_open`. Built: on a failed job with an open retry, `decideSettle` reads the PR once `decideRetry` has stopped waiting for the push (the run is over, or the abandon window ended). The close, a human merge or a refusal then follows as in rows 4 to 8. Acceptance: `job-steps.test.ts` "a later turn's push died unsettled beside the recorded PR" (`red-f1-dead-push-wedge.txt`).
- **A PR that openPr never recorded is found by its branch (F2).** Invariant 18 had a hole. When `openPr` died after GitHub opened the PR and before `pr.opened`, row 8 saw no PR and opened attempt n + 1 beside it. Built: when no PR is recorded and any turn of the attempt dispatched `openPr`, `decideRetry` returns a new step, `find_pr { branch }`. It reads `GET /pulls?head=<owner>:<branch>&state=open` (one GET, `GITHUB_READS.branchPr`) into `RunMemory.branchPr`. An open PR whose head the factory pushed is closed by the same `close_pr` effect, a foreign head is refused `pr_not_owned`, and no open PR opens the attempt. The `RetryRecord` names such a PR with a url built from the repository and number, because GitHub's url was never recorded. The heads the factory pushed move from `PrView.ownedHeads` to `JobProgress.attempt.ownedHeads`, because a push owns its head whether or not a PR was recorded. `closePr` takes the bot login from the run's read of the PR it closes, not from a recorded observation. A close that finds such a PR merged spends the request as `close_refused` and says so, because no PR is recorded for `decideSettle` to read. A second press finds no open PR and starts the attempt. Bugbot found that case on 305b2a2, where it wedged the request. For §9, `find_pr` is a read, so its `originOf` row is `world`, like `observe_pr`. Acceptance: `job-steps.test.ts` "no PR was recorded, but an openPr run of the attempt ran" and `retry.test.ts` "a PR that openPr opened and never recorded is found by its branch and closed before attempt 2 starts" (`red-f2-unrecorded-pr.txt`).
- **A stop on a swept sandbox ends the turn (F4).** `classify` in `apps/workflows/src/failure.ts` now asks `hasEnded`, so the SDK's 409 `SandboxEndedError` with `sandboxStatus` `terminated` or `errored` is `gone` everywhere `classify` decides: `deliver_control` under a stop, and `runTurn`'s give-up, which now ends such a turn `failed_sandbox`. A 409 without that status stays `repeatable`. Acceptance: `failure.test.ts` and `advance-job.test.ts` "a stop whose sandbox is gone (the SDK's SandboxEndedError for a swept sandbox)" (`red-f4-stop-terminated.txt`).
- **An answer prompt at its maxima fits a turn (F7).** At the schema maxima (question 2 000, three options of 500, answer 4 000, all newline-heavy) the answer prompt reached 19 537 characters on attempt 1 and 21 038 with the retry block, over `TASK_MAX` (15 426). Built: the quoted question is cut to 1 500 characters, and the owner's answer gets what is left of `PROMPT_MAX` after the origin block and the closing lines. A plain answer of 4 000 characters stays whole at every other maximum (14 545 characters with the retry block). Only a newline-heavy answer is cut. Acceptance: `registry.test.ts` "an answer prompt at the schema maxima fits a turn" for both question sources, with and without a retry (`red-f7-answer-prompt.txt`).
- **The note keeps the log scrub (F3, accepted).** The note goes through `untrusted()`, which redacts any run of 40 or more token characters and keeps the last 400 lines. A 40-character commit SHA or a long path without dots arrives as `[redacted]`. A short SHA survives. Why: the prompt is stored in `turn.requested` and sent to the model, and the scrub is what keeps a token pasted into the note out of both. The owner can give a short SHA or a path the agent can find. The 400-line cut needs a 4 000-character note of lines under 10 characters, which no real note is.
- **Rollback below P3-5 is unsupported (F5, accepted).** The deploy window above holds for a roll-forward. After any retry has run, a P3-4 build cannot read the job's stream, as Risks says. Moving the schema widening into an earlier PR would put a reader-only release between P3-4 and P3-5 for a build nobody runs once P3-5 is out. Roll-forward only.
- **The close acts on the run's read (F6, accepted).** As recorded above, `closePull` has no GET of its own. A human push that lands inside the run, before its webhook hint, is closed with the PR. GitHub keeps the branch and the PR can be reopened. The superseded comment goes up before the PATCH, so a refused PATCH or a merge that wins the race leaves that comment on an open or merged PR. The page shows the refusal, and the comment's text is true of the factory's intent. The branch read of F2 has the same window.

**P3-6 (2026-11-30).**

- **`jobActions` answers three actions in P3-6.** §3.5 lists twelve. Built: `merge`, `retryRevert` and `retryJob`, each `true` (or `{ headSha }`) or a `No` whose reason the type narrows per action, for example `No<"role" | "not_failed" | "too_many_attempts" | "retry_open">`. `ActionState` holds only what those three read: `stage`, `attempt`, `stopRequested`, `prState`, `decision`, `merging`, `watch` and `retryOpen`. Why: the other actions have no gate yet, and fields with no reader would be guesses. Each later PR adds its action and its fields with its intent: `dismiss` in P3-7, `takeOver`, `handBack`, `steer`, `interrupt`, `stop` and `answer` in P3-8, `runCommand` in P3-9. `retryPr` keeps its own `prRetryBlock`. Acceptance: `core/board.test.ts`. Invariant 23 holds for the three intents that exist: the page renders `jobActions`, and `recordIntent` asks it again.
- **`recordIntent(db, me: Actor, job, intent)`.** P3-4 kept `recordIntent(db, by: ActorId, …)`. `jobActions` needs the role, so `recordIntent` now takes `Actor`, which is `Pick<Principal, "actor" | "role">`. The reactor's stop of a closed PR passes `AS_FACTORY`, the `factory` actor with the owner's rights. `submitIntent` passes the `Principal` it has. A new refusal `role` exists and no role can reach it until Phase 7. Test call sites changed only their `OWNER` constant.
- **The gate.** `approve_merge`, `retry_revert` and `retry_job` lock the `jobs` row, read `loadBoardRow(tx, job)` and ask `jobActions(actionStateOf(row), me)`. `stale_attempt` stays a check of the intent's `from` before the gate, because `jobActions` does not know which attempt the person saw. Each refusal keeps its P3-5 or Phase 2 shape: `stopping` is `already_stopped`, `merging` and `not_offered` are `not_allowed { merge: "not_offered" }`, and `retry_open` carries the first note from the row. Acceptance: `db/retry.test.ts` "recordIntent refuses retry_job exactly when jobActions over loadBoardRow does not offer it" and "loadBoardRow reads the row listBoard shows".
- **`BoardRow` gains `prState` and `retry`.** `observed` is null until a read stored the checks too, so the gate reads `jobs.pr_state` itself, as `recordApproval` did before. The first full run caught this: two merge-approval tests set `pr_state` without `checks`. The card omits both and carries `acts: ActionState`.
- **One view per attempt, at the top level.** §0 says `attempt.started` starts a new `AttemptView`. Built: `JobView` keeps the current attempt's fields at the top level, and `attempt.started { retry }` resets them (`attemptReset()` in `live/timeline.ts`, a function so that each reset gets its own collections). Earlier attempts survive as `AttemptRow`s built from the retry record, which already carries the cause, the outcome, the PR and who closed it, the spend and the sandbox window. A divider item `{ kind: "attempt" }` sits before the new attempt's rows with the note. Why: every reader of the view reads the current attempt, and nothing on the page reads an earlier attempt's controls or turns. Acceptance: `live/timeline.test.ts` "attempt.started starts a new attempt view: …". Invariant 16 holds on the page: attempt 1's stop does not read as stopping, and `view.pr` is attempt 2's.
- **Cost.** `jobCost(view)` is now the current attempt's cost, and `jobTotal(view)` adds every earlier attempt's `spendUsd`. The header shows "$x · $y in total" from attempt 2 on. The board card's `costUsd` already summed every turn of the job, so it is the job total and says "total" from attempt 2 on.
- **The role reaches the page through `MeProvider`.** The dashboard layout provides `{ actor, role }` from `requirePrincipal()`, and `useMe()` feeds `jobActions` in the merge, revert and retry panels.
- **Refusal text has one home.** `jobs/refusals.ts` holds `NO_TEXT` for every `ActionRefusal`, `retryJobMessage` for a refused intent and `retryRefusedText` for `attempt.retry_refused`. The contract names `jobs/actions.test.ts`. The test is `jobs/refusals.test.ts`, because a `"use server"` module may export only async functions.
- **The page's Retry and Attempts are sections, not tabs.** `components/job/retry-form.tsx` and `components/job/attempts.tsx` render under the merge panel in `job-live.tsx`'s header. They stay there after the integration with P3-3's tabs, because they act on the whole job, as the driver bar does (P3-10, Integration).
- **Live check (2026-11-30).** Both services ran 824750c, then factory-web ran a9d86c9, and both returned to main at 01e546b (web `dep-dc6ff295efls738mlclg` live, workflows `wfv-dc6ff2d6e07s73dqbdcg`). No migration and no env change. The agent's browser is not signed in to GitHub, so the press went through `smokeRetry`, the same `submitIntent` call the page's form makes, and a one-off job on factory-web ran `apps/web/scripts/retry-check.ts`, which folds the job page's view with `loadJobView` and asks `jobActions` over the view and over `loadBoardRow`. The screenshots and the video come from a local `next dev` against a local Postgres seeded through the real writers (`claimJob`, `recordTurnFact`, `recordPrResult`, `submitIntent`, `startEffect`, `finishEffect`, `recordJobFact(attempt_opened)`, `requestTurn`).
  - Job E (`dashboard:2a684466…`): `smokeTurn` opened #173 with a not-confident assessment, and `smokeControl` stopped it. Before the press, the page offered Retry (`retryJob: true`) and the intent gate agreed. `smokeRetry` with a note closed #173 with the "Superseded by attempt 2" comment (closed by `marshal-factory-9f4514[bot]`) and started attempt 2. The page then showed stage `verifying`, attempt 2, `view.pr` null, one divider with the note, `failure: stop` and `#173 closedBy: factory`, and the Attempts list with attempt 1's cost ($0.47) and "kept until 2026-12-03T04:05Z". A second press with `from: 1` answered `stale_attempt { attempt: 2 }`. Attempt 2 opened #175 on `factory/d-2g6usz4p-a2`. The card read attempt 2, $0.98 in total, and the page $0.51 for the attempt. Attempt 2 was then stopped (`control-stop-a2:<job>`).
  - Job F (`dashboard:7b75dd26…`): after the stop, `gh` pushed a commit to `factory/d-f6moildm`. `smokeRetry` was refused `pr_not_owned`, the job stayed `failed` with attempt 1, and the page offered Retry again with the refusal above it.
  - **The check found a page bug.** `decideRetry`'s `pr_not_owned` detail already ends with "Close it on GitHub, then press Retry again.", and the page appended its own next step, so it read "…press Retry again.. The factory closes only a PR it pushed. Close PR #174 on GitHub, then press Retry again." a9d86c9 shows that detail as written, and `refusals.test.ts` fails on 824750c (`/tmp/swarm-p3-6/red-refused-duplicate-step.txt` on the owner's machine). The same check showed Merge on a stopped failed job answered `stopping`. It now answers `not_offered` for any stage but `pr`. The re-check on a9d86c9 shows the refusal once.
  - #174 and #175 were closed by hand afterwards. No smoke job merged.
- **Bugbot.** One finding is fixed. The reset was a module-level object, so `Object.assign` handed every view that started attempt 2 the same `turns` array and the same maps, and a later push landed in all of them. `timeline.test.ts` "two views that each start attempt 2 share no state" fails on bbbdad8 (`/tmp/swarm-p3-6/red-shared-reset.txt`). The live check folded only one attempt-2 view per process, so its readings stand. Two findings are dismissed. The card keys test was read on the commit of failing tests, and 76466df updated it. `loadBoardRow` parses the stored `pr.failed` reason as `listBoard` does. Only `recordPrResult` writes that reason, through `StoredPrFailure`. A row it could not parse would break the board in the same way, so the gate adds no new failure.
- **Rebased onto the P3-5 fix round (857676744ad3).** The rebase conflicted only here. The page read none of `PrView.ownedHeads`, and the new `find_pr` step writes no event the page folds, so no page code changed for them. One case did change the page. A close that finds an unrecorded PR merged is spent as `close_refused`, and the page read every `close_refused` as "GitHub would not close the PR: … Close the PR on GitHub, then press Retry again." For a merged PR that blamed GitHub, asked for a close that cannot happen, and named "the PR" because no PR is recorded. The page now folds the open request's `close_pr` effect into `JobView.closing` (its number, and `merged` once the effect answers `already_merged`), so the refusal names the PR the close acted on. A merged one reads "PR #n was merged on GitHub before the factory could close it, so its work is on main. Press Retry again only to start a new attempt anyway. That attempt is not told about PR #n." The last sentence is the r2 verdict's N1. Any other close refusal reads "PR #n was not closed: …", because `closePr` refuses some closes itself (N4's "The factory has not observed its own PR's author yet", a moved head), and the timeline no longer shows a refused close as "Not merged: …". Acceptance: `refusals.test.ts` and `timeline.test.ts` "a close of a PR openPr never recorded names that PR, one found merged reads as merged, and a refused close is not a refused merge" (`/tmp/swarm-p3-6/red-close-refused-text.txt`), and `/tmp/swarm-p3-6/review-08-retry-refused-merged-local.png`, from the same local seed with that job added (`local-p36-seed-08.ts`).
- **Bugbot on the rebased head.** One finding is fixed. The Retry form waits after a press until the panel swaps to "Starting attempt n". A refusal the reactor writes within the same feed read as the request (a fast `pr_not_owned`) folds both events at once, so `view.retry` is never set, the panel never swaps, and the form kept its spinner and a disabled Retry until a reload. The view's refusal now carries its `requestId`, and the form stops waiting once `retryAnswered(view, requestId)` holds for its own request. Acceptance: `timeline.test.ts` "a request refused in the same read it was recorded in still answers the press that made it" (`/tmp/swarm-p3-6/red-refused-same-read.txt`).

**P3-7 (2026-11-30).**

- **The attention carries its instance.** §4 keys an item on "the fact that made it". Built: `question` carries its `id`, `text` and `options`, `pr_failed` and `interrupted` carry the latest `turn`, and `would_merge` and `handover` carry the decision's `headSha`. A `failed` item keys on `BoardRow.stageEventId`, the failing move. `revert_failed` keys on `mergeIdOf(job, attempt)`. `BoardRow.question` is the open question, not its text, because the inbox answers it in place. Why: `inboxItemOf` reads only the card, and §3.6 adds `questionId` and `turnId` for this purpose. Each now sits beside the attention it names. Acceptance: `core/inbox.test.ts` "one row per Attention kind" (a `Record` over `Attention["kind"]`, so a new kind does not compile).
- **`inboxItemOf(card)` takes no `now`.** §4 passes `now` for `held_idle` only. P3-8 adds `taken_over`, `held_idle` and the parameter. A parameter with no reader would be a guess. `inboxOf` sorts by rank, then oldest first.
- **`InboxItem` is `{ key, kind, since, card }`.** §4 lists `title`, `detail` and `acts`. Core holds no copy: the row renders the detail from `card.attention` and `card.stageCause`, and `card.acts` is the `ActionState`. `since` is the card's `stageAt`.
- **`INBOX_KINDS` has no `held_idle`, and `idle` offers `steer` and `dismiss`.** §4 lists `held_idle` and gives `idle` Stop too. `held_idle` needs the hold of P3-8. Stop has no `jobActions` answer yet, and P3-6 rules that the page shows only what `jobActions` answers. The idle row links to the job page, where Stop is.
- **`jobActions` answers `dismiss` and `steer` in P3-7.** P3-6 named `steer` for P3-8. The review item's Request changes is a steer at stage `pr` (§4), and the intent already exists, so its gate came with the inbox. `steer` is `true | No<"role" | "stopping" | "no_control">`. `recordControl` asks it for a steer under the row lock. Interrupt and stop keep their Phase 2 checks until P3-8. `ActionRefusal` gains `no_control`. `ActionState.dismissible` (§3.5 calls it `item`) is the card's item when its kind can be dismissed, so `dismiss` is that `ItemKey` or `No<"role" | "not_offered">`. A question has no dismiss. The job page's `actsOf` sets `dismissible: null`, because the page has no Dismiss. `recordIntent` builds the state with `boardCard(row).acts`, and `actionStateOf` is no longer exported. Acceptance: `db/intents.test.ts` "dismiss with a stale item key returns item_changed" and "a question cannot be dismissed".
- **Dismiss refusals.** A key that is not the card's current item is `item_changed`. A card with no item a person may dismiss is `not_allowed { dismiss: "not_offered" }`. A second press of the same key returns the first intent, as the key `dismiss:<job>:<item_key>` dedupes. Dismiss writes no wake, because the reactor has nothing to do. The append's notify still moves the board stream.
- **A `pr_failed` item is a question that links to Retry PR.** §4 makes `pr_failed` the factory's own question, and `INBOX_ACTIONS.question` is `["answer"]`. No answer form fits a PR failure, so the row shows the failure hint and a link to the job page, where Retry PR lives (`prRetryBlock`, outside `jobActions`).
- **One provider.** `live/board-provider.tsx` holds `BoardProvider` and `useBoard`. The dashboard layout reads `listBoard` once and wraps the header and the page, so the board, the inbox and the badge share one `EventSource`. The home page no longer reads the board itself. `badgeOf` in `live/use-board-feed.ts` is `inboxOf(cards).length`. Acceptance: `web/live/use-board-feed.test.ts` "the badge count equals inboxOf over the same feed and drops when a card leaves".
- **`smokeInbox` writes the fixture in one transaction.** A failed revert cannot be produced on demand. The fixture appends `job.claimed`, `attempt.started`, the move to `merged`, `merge.recorded` (`via: factory`, PR #999999, which does not exist) and `watch.ended { revert_failed }` with a detail that names it a fixture. It has no turn and no sandbox, so the reactor settles it at once. Acceptance: `ops/smoke-inbox.test.ts` "the fixture is one revert_failed inbox item that the reactor leaves alone".
- **Live check (2026-11-30).** Both services ran f02bd24, then factory-web ran 345f84a and 5f6b3b4 (the check script), and both returned to main at 01e546b (web `dep-dc6gmh6i0phs738tvgv0` live, workflows `wfv-dc6gnjp7lnhs73f41220`). Migration 0027 is applied. The agent's browser is not signed in to GitHub. Each press went through `apps/web/scripts/inbox-check.ts`, a one-off job on factory-web that calls the same `submitIntent` as the inbox's forms and prints `inboxOf(listBoard)`, the badge and `jobActions` for the watched jobs.
  - Four kinds were live at once. An agent question came from `smokeTurn`. A review came from a not-confident handover, which opened #176. Two jobs were stopped at `pr` and became failed items with no attention, the stopped-after-done case. `smokeInbox` added the revert_failed fixture.
  - The answer (option 0) was recorded, and the question item went when the reactor moved the job on. Merge in the review item merged #176, and the item went at `merging`. Dismiss on the first failed item hid it, and a later fresh read still hid it. Retry on the second failed item started attempt 2, which opened #180 on `factory/d-ibkhwdbh-a2`. The factory closed #178 as superseded. The badge equaled the listed count at every read: 187, 185, 185, 184.
  - **The live inbox lists 184 items.** Every failed, waiting and handed-over job from earlier live checks is an item, and no item ages out. §4 has no age rule, so this PR keeps it. The operator may want an age limit, or a Dismiss on many items at once.
  - Cleanup: the question job and attempt 2 were stopped before anything could merge. #177, #179 and #180 were closed by hand. The fixture was dismissed.
- **Screenshots and video come from a local `next dev`** against a local Postgres. The seed ran the real writers (`claimJob`, `recordTurnFact`, `appendTurnLines`, `moveStage`, `recordPrResult`, `submitIntent`) and the real reactor, `advanceJob`, over a `FakeGitHub`, for every item kind. The review, the merge, the failed revert and attempt 2 came from the reactor itself.
- **Bugbot.** One finding is fixed. A `revert_failed` item keyed only on the merge id, so a revert that failed again after the owner's one Retry revert rebuilt the dismissed key and stayed hidden. The attention now carries `retried`, and the retried failure keys on `<merge id>:retry`, as `watch.ended` keys it. Acceptance: `core/inbox.test.ts` "a revert that fails again after Retry revert is a new item, even after the first was dismissed" (`/tmp/swarm-p3-7/red-revert-failed-again.txt`).
- **The board feed holds every job with an inbox item, however old.** `listBoard` read the 200 newest jobs by `stage_at`, so past 200 jobs the oldest failed and waiting jobs, the ones the inbox sorts first, left the feed, and the inbox and badge undercounted without a sign. `listBoard` now returns the 200 newest rows plus every older row with an item. A SQL filter wider than `inboxItemOf` (stage `failed` or `waiting`, `pr` with a decision, `merged` with a failed revert, or an interrupted latest turn) finds the candidates, and `inboxItemOf` decides. The inbox has no cap, so the page never shows "N of M". The board, the inbox and the badge still read this one feed through one stream: a change to an older item's job is an upsert, the item's end is a remove, and a reconnect's snapshot rereads it all. The board shows these older cards too. No age limit: that stays the operator's call. Acceptance: `db/board.test.ts` "listBoard holds every job with an inbox item however old, so the inbox and its badge never undercount" (`/tmp/swarm-p3-7-fix/red-f1-board-limit.txt`).
- **Every dashboard page holds the board stream.** The badge sits in the header of every dashboard page, and the badge must count the same feed as the list. So the provider stays in the layout, and each open dashboard tab holds one `EventSource` and one coalesced read per wake (at most one per 250 ms). A read of 206 jobs took 3.6 ms on a local Postgres. Scoping the provider to the board and the inbox would leave the badge stale or give it a second source.
- **A failed item shows its failure, not the last retry refusal.** §4 allows the detail to be "the last retry refusal". The refusal is not stored. It is the answer to a press, and the row shows it under the Retry button after a press. A stored refusal would be a second state for one fact.
- **Retry revert on the `smokeInbox` fixture does nothing and leaves the card at Reverting.** The fixture's merge has `sha: null`, and `decideWatchStep` takes no step for a merge without a sha, so no call reaches GitHub or Render, whatever `number` is. The card stays at `reverting` and leaves the inbox. Making it end would need a change to the Phase 2 watch, so the fixture's detail says not to press it. Acceptance: `ops/smoke-inbox.test.ts` "the fixture's merge has no sha, so a Retry revert on it reaches neither GitHub nor Render, even when its number is a real PR" (`/tmp/swarm-p3-7-fix/red-f5-fixture-sha.txt`).
- **`ItemKey` is capped at 1000 characters, not 400.** §4 caps it at 400. A failed item at the longest job id (210 characters) embeds the job id twice, once in the key and once in the failing move's event id, which comes to about 445. One key over the cap throws in `boardCard` and fails the board read for every page. Bugbot found it. Acceptance: `core/inbox.test.ts` "every kind keys within ItemKey at the longest job id, turn id and event id" (`/tmp/swarm-p3-7-fix/red-bugbot-itemkey-max.txt`).
- **Steer parity on the job page is P3-8's.** The job page draws its message box from `messageRoute(view)`, not from `jobActions().steer`. The two agree on the stage set and on stop today. P3-8 moves the page to `jobActions` with `takeOver`, `interrupt` and `stop`.

**P3-8 (2026-11-30).**

- **Command edits are read before P3-9 writes them.** §3.4 gates a hand back and the automatic merge on command facts, and P3-9 adds their writer. Built: `commandsOf` in `core/commands.ts` folds the attempt stream's `turn.requested`, `pr.opened`, `pr.failed`, `command.requested` and `command.ended` into `CommandsView { open, unpushed }`. `loadJobProgress` (`JobProgress.commands`), `loadBoardRow` (`BoardRow.commands`) and the job page's fold call it, so the three readers agree. The board pays one existence probe on the attempt stream per row and folds nothing for a job with no command. Tests seed command facts with `insertEvents`. Acceptance: `core/commands.test.ts` and `db/board.test.ts` "a command stays unpushed on the board row after a later turn's open_failed, and is pushed by a settled empty diff".
- **One count decides, `commandsUnpushed`.** §3.4 has `commandsSinceTurn` decide the hand back's steer and the answer prompt, and `commandsUnpushed` hold the automatic merge. A command, then a steer turn interrupted before it pushed, then a hand back with no note leaves nothing since the turn and one command unpushed. No steer was written, and the automatic merge waited for a turn that never came. Built: the unpushed commands decide all three, as §3.4's own sentence "When the count is not zero and the stage is not `waiting`, a hand back always writes the steer" says. `ActionState.commandsSinceTurn` and `CommandsView.sinceTurn` are deleted. The driver bar's notice reads the unpushed count and whether a turn is live. At `waiting` the answer pushes them, with a live turn that turn does, and otherwise the hand back starts the turn that does. Acceptance: `db/intents.test.ts` "a hand back after a command whose steer turn was interrupted before it pushed still writes the fixed steer", `core/takeover.test.ts` "the answer prompt at waiting carries the commands no turn has pushed, though a later turn was requested", and `web/components/job/driver-bar.test.tsx` "a command whose steer turn was interrupted before it pushed …" (`/tmp/swarm-p3-8/red-fix-handback-unpushed.txt`, `red-notice-unpushed.txt`).
- **What pushes a command's edits.** §3.4 counts `pr.opened`, `pr.updated` or `pr.failed`. No `pr.updated` event exists, and a later push records `pr.opened` again. A retriable `pr.failed` such as `open_failed` leaves the edits off the PR. Built: only `pr.opened`, or a `pr.failed` with reason `no_changes` (a settled empty diff), pushes. Acceptance: `core/commands.test.ts` "a later turn's PR pushes the commands when it opens or finds no change, and not when it fails any other way" (`red-fix-pr-settled.txt`).
- **The hand back's text.** The steer is the note, then §3.4's fixed paragraph (`COMMANDS_PARAGRAPH` in `core/prompts.ts`) and the unpushed commands quoted through `untrusted()` and `quote()`. Each command is cut to 500 characters and 20 lines, in a block of at most 2 000 characters. The note is cut so the steer fits `MESSAGE_TEXT_MAX`, and the note stored in `driver.changed` is trimmed. The answer prompt's budget subtracts the block. At `waiting` a non-empty note is refused `no_control`, and the page reads it as "… Answer the question instead.". Acceptance: `core/takeover.test.ts` "a note becomes the steer, and commands since the turn add the fixed paragraph and their lines", `jobs/refusals.test.ts`.
- **`take_over` names the driver it displaces.** §3.1 says an owner may force a hold. Built: `{ kind: "take_over"; displaces: ActorId | null; requestId }`. `displaces` is the driver the press saw, the one the dialog names in "Take the job from Alice?", or null on a free job. An owner forces only when `jobActions` answers `"force"` and `displaces` is the current driver. Otherwise the owner gets `held_by` with the current driver. So a press made before someone else's take over landed never forces silently, and of two owners forcing one hold at once the second gets `held_by` with the first. A press that names a driver who has since handed back takes the free job as a plain `how: "take_over"`, because it displaces nobody. The first build carried `force: boolean`, and the fix round below replaced it. A forced hand back by an owner writes `how: "force"`. The activity log reads a forced change with a new driver as `took_over`, not `forced_hand_back`. Acceptance: `db/intents.test.ts` "a hand back by another member is refused and by an owner is how: force, and an owner forces a take over only when asked" and "a forced take over displaces only the driver its dialog named: two owners forcing at once give one winner and one held_by, and a hold handed back meanwhile is taken plainly", `events/activity.test.ts`.
- **Refusal shapes.** A take over by the person who already holds the job writes nothing and answers ok (§3.1 "ok, with the standing hold"). A take over during a pending stop answers `already_stopped`, the shape every intent already returns for `stopping`. A take over refused for `merging` is `{ refusal: "merging" }`, and Merge keeps its Phase 2 `not_allowed { merge: "not_offered" }`. `held_by` carries `by: ActorId | null`. `not_driver` carries `by` in `jobActions`, which the page uses to name the driver, and none as an intent refusal. Answer checks its key first (`already_answered`), then `jobActions`, whose `not_offered` maps to `question_closed`. Retry PR reads `prRetryBlock` before the transaction, so no second pool connection waits on the row lock, and applies it after the gate. A resent Retry PR with the same request id after someone took over now answers `held_by`. Acceptance: the held, merging, stopping and answer cases in `db/intents.test.ts`.
- **`jobActions` answers eight more actions.** P3-6 and P3-7 deferred them here. Built: `takeOver` and `handBack` (`true | "force" | No`), `interrupt` and `stop` (the carry-in: `recordIntent` asked `CONTROLLABLE` for them before), `answer`, `retryPr`, and the hold's part of `steer` and `merge`. `retryPr` answers only the role and the hold, and `prRetryBlock` decides the rest. `ActionState` gains `turns`, `live`, `question`, `driver`, `commandOpen` and `commandsUnpushed`. `retriablePr`, `sandbox` and `runCommand` wait for P3-9. `recordIntent` asks `jobActions` for every intent under the row lock. Acceptance: `core/board.test.ts` "jobActions for a member, for the driver and for an owner".
- **The card's attention carries `activeAt`.** §3.6 types it `{ by, idleSince: Date | null }`. Built: `{ kind: "taken_over"; by; since; activeAt }`, and `inboxItemOf(card, now)` decides `held_idle` from `now - activeAt`. Why: the browser reuses a card for minutes, so a field computed against the server's clock goes stale. The list and the badge ask with the same `useNow` time. `BoardRow.driver` is `{ by, since, activeAt }`. `listBoard(db, limit, now)` takes the clock, and its older-job filter takes any job with a driver, so an old hold past `DRIVER_IDLE_MS` is never missing from the inbox. The `held_idle` key's instance is the driver's `since` (§4), so a second idle stretch of a dismissed hold stays dismissed. `taken_over` ranks above `merging`, so the driver's own merge in flight reads "Taken over". Acceptance: `core/inbox.test.ts`, `db/board.test.ts` "listBoard holds every job with an inbox item however old …", and `web/live/use-board-feed.test.ts` "a hold crossing DRIVER_IDLE_MS raises the badge at the same now the list shows it" (`red-listboard-held-idle.txt`, `red-web-dismiss-held-idle-clock.txt`).
- **The inbox's idle row offers Stop.** P3-7 left it out because Stop had no `jobActions` answer. Acceptance: `web/components/inbox/inbox-row.test.tsx`.
- **The driver columns.** Migration `0028_jobs_driver` adds `jobs.driver` (plain text, parsed as an `ActorId` at read), `driver_since` and `driver_active_at`, all in `ATTEMPT_RESET`. A move to `failed` or `merged` clears all three, and `driverOf` drops the driver at those stages in the fold. `driver_active_at` moves with `greatest()`, and the fold takes the latest the same way. `answer.recorded` has no attempt in its payload, so it matches on `jobs.driver = by`, which holds only the current attempt's driver. Acceptance: `db/projections.test.ts` "jobs.driver_active_at moves on the driver's own steer, interrupt, answer and command, not on another person's, and db:rebuild reproduces it" and "a hand back and a move to failed or merged clear the driver", and `db/intents.test.ts` "attempt 2 has no driver".
- **`DECIDERS` and the held variants.** Every decide function takes `(p, reads, now)`, so `DECIDERS` holds the functions and the decider-class test compares them by identity. `decidePr` is its guard plus `decideLoops ?? verdictAt`, and `decideVerdict` is the guard plus `verdictAt`. `decideHumanEffects` is `decideEffects` with a scope. It performs an owner's merge and cancels a halted merge of either trigger. It has no `close_pr` branch, because only `decideRetry` performs a close (P3-5). Its check for an open merge ignores the automatic merges it skips. Before that fix, an automatic merge at an older head, open in retry, blocked the driver's Merge at the current head for the whole hold. Acceptance: `core/takeover.test.ts` "DECIDERS names every exported decide function exactly once …", "under every held fixture nextJobStep returns no factory step …" and "held, an automatic merge in retry at an older head does not block the driver's merge at the current head" (`red-fix-held-open-merge.txt`).
- **`originOf` today.** It answers for every `JobStep` kind, cause class, effect class and `ReactorFact` kind that exists, and P3-5's `find_pr` is `world`. `dispatch_command`, `end_lost_command`, `command_ended`, the `command` wait and `requestTurn`'s `busy` for an open command arrive with P3-9. `WaitReason` gains only `driver`. Acceptance: `core/takeover.test.ts` "originOf answers for a fixture of every JobStep kind …".
- **The factory check in `requestTurn`.** For a cause whose origin is `factory`, `requestTurn` takes the `jobs` row `for update` under the capacity lock and answers `conflict` while a driver is set. No path holds a `jobs` row and then waits for the capacity lock. Acceptance: `db/requests.test.ts` "a factory turn request while a driver is set returns conflict, and an owner's steer does not".
- **A take over racing a merge's start.** The take over locks the `jobs` row and then appends to the job stream. `startEffect` appends and then projects `merging` onto the row. Postgres aborts one with `40P01`, and P3-1's `isDeadlock` retries it, so the race ends with one winner. Acceptance: `db/intents.test.ts` "a take over racing a merge effect.started both finish with one winner", which fails with `deadlock detected` when `isDeadlock` answers false (`red-fix-takeover-deadlock.txt`). At the measured timing the merge always won, so the take-over-first branch is asserted but not exercised.
- **A crash point before the merge's PUT.** The live check needs `jobs.merging` held open. Built: `before-github-merge` in `JOB_CRASH_POINTS`, fired in `mergePr` after its head, stop and gate returns and before the PUT, so a replay crashes at the same point. Acceptance: `workflows/job/effects.test.ts` "a crash before the GitHub merge leaves the merge effect started, no PUT, and jobs.merging set, so a take over is refused merging".
- **`TASK_MAX` is tested in events.** `TURN_KINDS` and `OPENERS` lose `nudge` and `handback`. The value test (15 426) lives in `events/registry.test.ts`, because core cannot import events. Acceptance: `core/turns.test.ts` and `events/registry.test.ts`.
- **The page.** The driver bar takes the job page's view, not a `BoardCard` as call site 2 shows, and builds `jobActions(actsOf(view), me)` from the feed fold (§8). The view folds `driver.changed` and the facts `commandsOf` reads. An older attempt's `driver.changed` is ignored, and `attempt.started` resets the driver. A take over and a hand back each get a timeline row, and the hand back's row quotes its note. Steer, interrupt and stop read `jobActions`. A control refused `held_by` shows disabled with the driver's name, Stop stays open, and a control refused for another reason stays hidden as before. The layout names every card's driver at page load, so a driver who arrives live reads "Someone" until a reload. Acceptance: `web/live/timeline.test.ts` "takeover" and `web/components/job/driver-bar.test.tsx` (`red-web-timeline-driver.txt`).
- **The Retry form's wait has a test (carry-in, P3-6 verdict F2).** `RetryForm` is a hook shell around `RetryFormView`, which a bun `.tsx` test renders with `react-dom/server`. Acceptance: `web/components/job/retry-form.test.tsx` "a press refused in the same read it was recorded in frees Retry again", which fails on the revert to `state.kind === "recorded"` (`red-web-retry-form-waiting-revert.txt`).
- **`recordRevertRetry`'s gate has a test (carry-in, P3-6 verdict F1).** A `retry_revert` on a job with no failed revert answers `not_allowed { revert: "not_offered" }`. Acceptance: `db/intents.test.ts`.
- **Ops and checks.** `smokeTakeover` takes over (optionally forcing, by naming the driver in `displaces`) or hands back as the bound owner through `submitIntent`, and prints the driver and `jobActions`. `apps/web/scripts/takeover-check.ts` prints a job's card, driver, attention, inbox item and `jobActions`, and presses take over, hand back, steer, interrupt and stop through the page's `submitIntent`. `inbox-check.ts` passes the clock that `listBoard`, `inboxOf` and `badgeOf` now take. The scripts are outside the typecheck's include list, which is how that one went stale.
- **Test fixtures.** `core/progress-fixture.ts` (test-only) holds the `JobProgress` builders that lived inside `job-steps.test.ts`, and `takeover.test.ts` shares them.
- **Screenshots and video are local.** `/tmp/swarm-p3-8/review-01` to `review-14` and `review.mp4` come from a local `next dev` against a local Postgres. The seed ran the real writers, `submitIntent` (`take_over`, `approve_merge`) and `advanceJob` over a `FakeGitHub`. The `held_idle` hold's age is its `driver.changed` event's time, and the `jobs` table was rebuilt from the log. At 390 px the site header scrolls sideways, which predates this PR.
- **Live check (2026-11-30).** Both services ran dcaec93 (web `dep-dc6iclc9v7es73e0iua0`, workflows `wfv-dc6idn49v7es73e0lv60`). factory-web then ran d276228 and e06021b, which only extend `takeover-check.ts`. Both returned to main at 01e546b (web `dep-dc6iqa49v7es73e1p8s0` live, workflows `wfv-dc6iric9v7es73e1t17g` default). Migration 0028 is applied in production by the branch deploy, and main's migrator skips it. The agent's browser is not signed in to GitHub, so each press went through `takeover-check.ts` as a factory-web one-off job (the page's `submitIntent`), `smokeTakeover`, or `smokeControl`. Every smoke job asked for a not-confident assessment, so nothing merged on its own. The outputs are under `/tmp/swarm-p3-8/` on the owner's machine.
  - Job B (`dashboard:dab38125…`, #181): take over at `pr`. The card read `taken_over` by the owner and the inbox item went away. A commit on demo main made #181 conflict. While held, the board row showed a new observation, `mergeable: conflicting`, and a recorded decision with the conflict blocker, and no conflict turn started in the 10 minutes until the hand back. The hand back with no note wrote no steer, and conflict round 1 started within a minute.
  - Job C (`dashboard:1be124b9…`, #183): take over while its start turn was running (`implementing`, turn not ended). The turn ended `done` 12 s later, and `runTurn` opened #183 while held. Three steers became `changes { from: "owner" }` turns while held. Four interrupts were recorded and offered to the driver, and each settled `no_turn`. The turns took 15 to 25 s, and the workspace's task-run rate limit delayed each interrupt past its turn, so no interrupt reached a live turn. That delivery is Phase 2 code this PR does not change. The hand back with the note "Handing back: also add a final line …" wrote one steer, which became turn 5 at once.
  - Job A (`dashboard:ebf99551…`, #182): Merge, then a take over 0.2 s later in the same process. The take over answered `{ refusal: "merging" }`, and the card offered `takeOver: no:merging`. #182 merged, with `mergedBy` the App's bot. The automatic-merge path through `before-github-merge` was not run live. Its unit test covers it.
  - Job D (`dashboard:8084f464…`, #184): take over, then Stop. The job moved to `failed` with cause `stop`, and its sandbox was still `running` after the stop.
  - Job C again: take over, then `gh pr merge 183` by hand. The card moved to Merged, the driver was cleared, and Take over answered `terminal`.
  - Cleanup: B was stopped, and #181 and #184 were closed by hand. The commit that made #181 conflict stays on demo main.

**P3-8 fix round (2026-11-30).** The verdict on 6ec274a found one MEDIUM, one LOW and two nits. All are fixed. Each fix has a test that fails on 6ec274a, with the red output under `/tmp/swarm-p3-8-fix2/` on the owner's machine.

- **A PR merged by hand settles while held, beside an older head's open merge (F1).** §3.1 lets one automatic merge stay open beside a hold, for a head that has moved: a merge in 5xx retry, then a push that clears `jobs.merging`, then a take over. `decideSettle` withheld `human_merge` while any merge effect was open, and the held `decideHumanEffects` skips an automatic merge, so a PR merged by hand then sat as "Taken over" until the hand back. Invariant 22 and §3.3's "The PR is closed or merged on GitHub" row did not hold. Built: one predicate, `waitsForDriver`, names the effects a hold leaves alone (any effect but a halted merge or an owner's merge). The held effect scope skips them, and `decideSettle`'s open-merge check ignores them while a driver is set. Not held, the old merge still runs first and answers `head_moved`, as in Phase 2. Once the job is merged, the old merge is halted and `effectStep` cancels it. A halted merge that the read finds merged now ends with `MERGED_ON_GITHUB`, "The PR was merged on GitHub, so the factory did not merge it.", because the stop's text would put "Not merged: The job was stopped" on the timeline of a job nobody stopped. Acceptance: `core/takeover.test.ts` "a PR merged by hand settles as human_merge while held, though an automatic merge at an older head is open in retry; not held, the old merge runs first" (`red-f1-held-settle.txt`). Invariant 22 holds.
- **Two owners forcing one hold give one winner (F2).** `force: boolean` named no driver, so of two owners forcing Alice's hold at once both answered ok, and the second displaced the first, who had confirmed taking the job from Alice. Built: the `displaces` entry above. The dialog's form sends the holder it names. Acceptance: the `db/intents.test.ts` race above, on Postgres (`red-f2-forced-takeover.txt`). The kill matrix row "Two people take over at once" now covers a force.
- **Nits (F3).** The refusal-shapes entry now says where `not_driver` carries `by`. `ControlFormState` has its missing space.

**P3-9 (2026-11-30).**

- **The fold names the open command.** §6.5's `decideCommand` reads the open command's id, text and run, and P3-8's `CommandsView.open` was a boolean. Built: `open: OpenCommand | null` (`{ id, text, by, runId }`), and `command.started` joins `CommandFact`, so `loadJobProgress`, `loadBoardRow` and the job page's fold give the same open command. A start with no request opens nothing. Acceptance: `core/commands.test.ts`.
- **`decideCommand` is §6.5's five rows, after `decideStart`.** Row 1 waits on `turn`, row 2 records `command_ended { refused }` when the attempt's sandbox is not attached or was released, row 3 is `dispatch_command`, row 4 reads the run (`check_run`) and then `end_lost_command` once the run is over, row 5 waits on `command`. Every wait is `COMMAND_POLL_MS` (15 s). Why 15 s: a wait under `SHORT_WAIT.stepMs` (5 s) sleeps inside the reactor run with the run status it already read, so a killed run would read as alive until the run ends. Above it the run schedules a wake, and the next run reads Render again. `nextJobStep` turns a `request_turn` into a `command` wait while a command is open, `decideRelease` returns null, and `decideRetry` waits. `dispatch_command`, `end_lost_command` and the fact `command_ended` are `human`, so a hold does not silence them. They are not effects, so P3-8's `waitsForDriver` never sees them. Acceptance: `core/job-steps.test.ts` "every row of decideCommand", "a request_turn step becomes a wait while a command is open", "decideRelease and decideRetry wait for an open command", "a killed command run ends lost, held or not …" (`/tmp/swarm-p3-9/red-core-command-waits.txt`, `red-core-lost-redispatched.txt`).
- **The writers.** `recordCommandFact(db, ref, fact, expectedVersion?)`, not `(db, p, fact)`: the `runCommand` task holds no `JobProgress`. The reactor's `command.started` and `lost` pass the attempt version it decided from. The task's end is keyed only (`command-ended:<id>`), so the first end of a command wins, whoever writes it, and a start decided before an end is fenced out. An end wakes the job. `appendCommandOutput(db, ref, from, chunks)` appends chunk `from + i` at stream version `from + i + 1` under key `command-output:<id>:<seq>`, so a resent chunk returns the first. `loadCommandRun` gives the task the text, whether it ended, and the attempt's sandbox and workspace. Acceptance: `db/commands.test.ts`.
- **`commandIdOf` lives in `db/jobs.ts`, beside `turnIdOf`.** §6.5 puts it in core. Core imports no `node:` module and is bundled for the browser, and `digest32` (sha256, base32) is already in `jobs.ts`.
- **The intent.** `run_command { text, requestId }` locks the `jobs` row, reads the attempt stream's head, then the board row, asks `jobActions`, refuses a text that `scrubText` would change (below), and appends `command.requested` against the head it read, key `command-requested:<id>`. A turn requested before the head read is live in the row (`turn_live`). One whose append is still open makes the command's append wait on the stream-version index and fail, and the retry reads `turn_live`. The fence also covers a turn that commits between the row read and the append. That window is not exercised by a test (`red-db-command-unfenced.txt` shows the race test passes without the fence, for this reason). `requestTurn` answers `{ kind: "busy"; command }` while a command is requested or running. Acceptance: `db/requests.test.ts` "requestTurn is busy while a command is open …" and "a steer's turn and a command that race get one winner" (`red-db-request-turn-busy.txt`), `db/intents.test.ts` "run_command …" (`red-db-run-command-unscrubbed.txt`, `red-db-run-command-released.txt`).
- **A command and an openPr never share the checkout.** §6.5 keeps a command from a live turn only. `openPr` collects and pushes the checkout after its turn ended, so a command beside it could push half an edit. Built: `ActionState.pushing` is true while the latest turn has more `pr.dispatched` than `pr.failed` and no `pr.opened`. Counting, not the latest event, because a run may settle before its own dispatch is recorded, as `prStateOf` already allows. `BoardRow.prPushing` and the page's fold count the same way. It refuses `run_command` with `turn_live`, `decideCommand` row 1 waits for it as for a turn, and `nextJobStep` turns `dispatch_pr` and `revive_pr` into a `command` wait while a command is running. A requested command does not hold a PR back, so the two never wait on each other. The milliseconds between `runTurn`'s `turn.ended` and its `pr.dispatched` are not covered. Found by Bugbot on #54. Acceptance: `core/job-steps.test.ts` "a command waits for an openPr in flight …" (`red-core-command-pr-race.txt`), `core/board.test.ts`, `web/live/timeline.test.ts` "a run that settled before its dispatch was recorded …", `db/requests.test.ts` "the board row counts an openPr in flight until its run settles" (`red-db-late-dispatch.txt`).
- **`jobActions.runCommand` and `ActionState.sandbox`.** `sandbox` is `attached` or `kept` (stage `failed`) when the attempts row has a sandbox and a workspace and the job stream has no `sandbox.released` for the attempt, else `none`. `BoardRow.sandboxLive` carries it. The answer: `terminal` when merged; off `failed` it needs the hold (`not_held`, `held_by` with the driver, also for an owner, since §3.3 gives Run command to the driver only and the owner's way in is a forced hand back) and no pending stop (`stopping`); then `turn_live`, `command_open`, `no_sandbox`. A failed job needs no hold. `ACTION_REFUSALS` and `IntentRefusal` gain `turn_live` and `no_sandbox`. Acceptance: `core/board.test.ts` "runCommand in jobActions".
- **The task's name and policy.** `TaskName` and `RETRY` gain `runCommand` (`maxRetries: 0`), `TASK_TIMEOUT_SECONDS.runCommand` is 300 (the 120 s wall, the kill grace and a resume), `commandRunKey(id)` is `runCommand:<id>:1`, and `KickReason` gains the cause `command`, which the task's end kicks.
- **A command holding a secret is refused, not stored redacted.** §6.5 stores the text after `scrubText`, and the task runs the stored text. The live check showed that the `NAME=value` rule takes everything up to whitespace, so `ANTHROPIC_API_KEY=…; echo …` became `ANTHROPIC_API_KEY=[redacted] echo …`, a different shell line, and `X_TOKEN=…;cd sub && rm -rf build` would run its `rm` in the workspace root. Built: `run_command` answers `secret_in_command` when `scrubText` would change the text, and the page says to read the value from a file or the environment. Acceptance: `db/intents.test.ts` "run_command … with a secret in its text …" (`red-db-secret-in-command.txt`), `web/jobs/refusals.test.ts`.
- **No upload: the text travels base64 in the exec.** §6.5 uploads the text to `/tmp/cmd-<id>.sh`. A root upload to a path in `/tmp` follows a symlink the agent planted there, the P3-2 F1 class. Built: `driver exec-command <id> <workspace> <base64 text>`. The verb runs `timeout -k 5 120 bash -c 'cd -P -- "$1" || exit 2; exec bash -c "$2"'` as the agent uid (spawn with uid and gid, so no supplementary group), from `/`, with stdin `/dev/null` and an environment of `PATH` and `HOME` only. The agent's shell enters the workspace, so root never resolves a path the agent controls; root only `lstat`s it first and refuses a link. It refuses to run as root (exit 3) and a workspace that is not a directory (exit 2). Both read as `exit_nonzero`. The crash point `after-upload` is `before-exec`. Acceptance: `driver/bin/exec-command.test.ts` in a Debian container with a real uid split (`red-exec-command.txt`).
- **A repeated exec runs nothing.** `execStream` retries a 429 or 503 while it opens the stream. If Render had started the command, a retry would run it twice. Built: the verb claims `<factory root>/commands/<id>` with `O_CREAT | O_EXCL` in a root-only directory (mode 0700) before it runs, and a second exec of the same id exits 4 with "already ran … runs at most once". Acceptance: `driver/bin/exec-command.test.ts` "a command id runs at most once, even when the exec is repeated" (`red-exec-command-twice.txt`).
- **The verb pipes and lets go.** When `timeout` exits, the verb waits at most 1 s for the pipes and then closes them, so `server &` in a command does not hold the exec open until it times out and reads `lost`. `COMMAND_EXEC_TIMEOUT_MS` is the wall plus 65 s.
- **Output is cleaned whole lines at a time.** The task holds a stream's unterminated tail until its newline, up to 16 000 characters; past that the line goes out cut to `DISPLAY_LINE_MAX` and the rest of it is dropped up to its newline. A PEM block is not held: each stream remembers that its released text stopped inside a key (`PEM_BLOCK`, now exported from `sanitize.ts`), and redacts the next lines until the END line. Flushes are at most 500 ms apart. Chunks are at most `chunkBytes` characters, never splitting a surrogate pair. `bytes` counts the UTF-8 bytes stored, and storing stops at exactly 256 KiB with `truncated`. If the exec throws, the task records `lost` with what it stored. A database failure during a flush fails the run with no end, and row 4 records `lost`. Acceptance: `workflows/command/run-command.test.ts` "output is sanitized and scrubbed before the database and capped at 256 KiB with truncated", "a killed run is not retried and ends lost" (`red-run-command.txt`, `red-reactor-lost-command.txt`).
- **`smokeCommand` is a sibling ops task.** `run` submits `run_command` as the bound owner through `submitIntent`, with an optional crash point: it starts `runCommand` with the crash point under the key `runCommand:<id>:1` before the kick, so the reactor's dispatch returns that run. `show` prints the command's state, run, end and stored output. `apps/web/scripts/command-check.ts` prints a job's command events with their times, the page's fold and `jobActions`.
- **The page.** §8's Command tab was a section under the driver bar, since this base had no tabs. It is now the Command tab (P3-10, Integration). `JobView` gains `commands` (each with its text, author, request id, phase and output chunks in `seq` order, a repeated `seq` skipped) and `sandbox`, both reset on a new attempt. `actsOf` fills `sandbox` the way `loadBoardRow` does. A press reads as waiting until the feed shows a command with its request id. Output is a `<pre>` of text spans under "Sandbox output, untrusted". Acceptance: `web/live/timeline.test.ts` "commands", `web/components/job/command-box.test.tsx` (`red-web-timeline-commands.txt`, `red-web-command-box.txt`, `red-web-refusals-command.txt`).
- **Screenshots and video are local.** `/tmp/swarm-p3-9/review-01` to `review-11` and `review.mp4` come from a local `next dev` against a local Postgres. The seed ran `submitIntent` (`take_over`, `run_command`, `stop`), then `recordCommandFact` and `appendCommandOutput` with output passed through `sanitizeDisplay` and `scrubText`, the task's part played by a local watcher. No sandbox ran.
- **Live check (2026-11-30).** Both services ran 989ce1e (web `dep-dc6jcku8bjmc7387ab2g`, workflows `wfv-dc6jckt6e07s73e6019g`), then web 50dc553 (`dep-dc6jeqs9v7es73e3k5vg`), then both bd32aeb (web `dep-dc6jl1qjnfac73ah3e00`, workflows `wfv-dc6jkm5g1s2s73cq1bi0`). Both returned to main at 01e546b (web `dep-dc6jsanf3r2c73ab6mog`, workflows `wfv-dc6jruuc6qcc73cg9ft0`). Presses went through `smokeTakeover`, `smokeCommand` and `smokeControl` as the bound owner, and reads through `command-check.ts` and `activity-check.ts` as factory-web one-off jobs. Both smoke jobs asked for a not-confident assessment. The outputs are under `/tmp/swarm-p3-9/` on the owner's machine.
  - Job A (`dashboard:38d9595d…`, #186): taken over at `pr`. `bun install; bun test` ran in the workspace: `command.started` 08:43:33.573, the first two output chunks 08:43:35.441, `ok` with exit 0 at 08:43:35.464 (7 pass). A ticking command stored `tick 1` and `tick 2` 5.0 s apart. `id` read `uid=1001(runner) gid=1001(runner) groups=1001(runner)`, `printenv` showed `HOME` and `PATH` and bash's own `PWD`, `OLDPWD`, `SHLVL` and `_`, and `cat /opt/factory/git/*` answered `Permission denied`. A token assembled at run time and an `ANTHROPIC_API_KEY=` line printed as `[redacted]`, the ANSI escape was gone and U+202E read `⟦U+202E⟧`. `sleep 200` ended `timeout`, exit 124, at 120.0 s after its first line. 300 000 bytes of base64 lines stored exactly 262 144 bytes in 64 chunks, `truncated`. A hand back while `sleep 200` ran answered `command_open`. The ticking command's run was cancelled with `render workflows cancel` at 08:47:57; `command.ended { lost }` was recorded at 08:48:09.5, the two chunks stayed, and nothing ran it again. A steer and a command pressed together: the steer was recorded at 08:49:43.285 and the command at 08:49:43.484, the command ran to its end at 08:49:47.582, and the steer's turn was requested at 08:49:48.782. A command appended "6. Edited by the owner through the Command box." to the notes file, and a hand back with no note wrote the fixed steer ("The owner ran these commands in this checkout. …") with the command quoted. Its turn ran, and #186's new head 6cd31b3 holds the line; nothing merged. The activity log lists each command as `ran_command` by `ski043`, the take overs, the hand back and its steer. A command holding an `sk-ant-` key answered `secret_in_command` on bd32aeb.
  - Job B (`dashboard:fbf00428…`, #185): stopped to `failed`. `git status --short; git log --oneline -1` ran with no take over and ended `ok`.
  - Cleanup: both jobs are `failed`, and #185 and #186 were closed by hand.

**P3-9 fix round (2026-11-30).** The verdict on #54 at 6f2d8ee found F1 (MEDIUM), F2 and F3 (LOW), a wrong sentence (F4) and three INFO items. Each fix has a test that failed first (`/tmp/swarm-p3-9-fix/red-*.txt`).

- **`lost` is recorded only after the sandbox confirms the command is stopped (F1).** A killed or cancelled run, or a failed exec, left the remote `timeout bash …` running for up to 125 s after `command.ended { lost }` released the box, so a turn, an `openPr` push or a hand back could run beside it, against invariant 26. Two fixes were open: stop and verify, or hold the box until the hard deadline. The hold would be `command.started` + the task's 300 s + 125 s, so after a crash the page would show a running command for about 7 minutes, and it would still not stop a process that left `timeout`'s group (F2). Built: stop and verify. A new verb, `driver stop-command <id>`, claims the id's marker in `<factory root>/commands`, so no exec of that id starts after it, then kills every process carrying the command's marker (F2) and exits 0 only when none is left for 1 s. The 1 s covers an exec of the same id that claimed the marker and has not spawned yet. `DriverHost.stopCommand` runs it through the default bounded exec and throws on any other exit. `decideCommand` row 4 is `end_lost_command { command, sandboxId }`, with `sandboxId` null when the attempt's sandbox is not attached or was released. `performJobStep` calls `JobDeps.stopCommand` first and records `lost` only when it resolves or the sandbox is gone. Any other failure throws, so the command stays open, the box stays held, and the next wake tries again. The task calls `CommandDeps.stop` after every exec, whatever it answered, and writes the end only after the stop resolves. If the stop fails it throws with no end, so row 4 takes over. The live re-check found why every exec, not only a failed one: a SIGKILL of the root verb made Render's exec answer exit -1 instead of throwing, and the task at 712725c recorded `exit_nonzero` while `setsid sleep 3111` and `sleep 3112` ran on. An exit below 0 now ends `lost`. The cost is one more exec and at least 1 s before each end. A repeated exec that finds the marker claimed (exit 4) now stops the marked processes before it answers, so the run its lost stream started does not outlive the end the task records. Acceptance: `driver/bin/exec-command.test.ts` "stop-command kills a command whose driver was killed, and a stopped or never-run id never runs after" (Docker, `red-exec-command-f1-f2.txt`), `core/job-steps.test.ts` "every row of decideCommand", `workflows/command/run-command.test.ts` "output is sanitized …" (the stop before an ordinary end), "a killed run is not retried and ends lost", "a failed exec stops the command in its sandbox before it records lost …" (with the -1 case, `red-run-command-verb-killed.txt`) and "a sandbox that is gone holds no command …" (`red-core-lost-stops-refused.txt`, `red-run-command-stop.txt`).
- **Nothing carrying the command's marker outlives it (F2).** `timeout` signals only its own process group and nothing at a normal exit, so `setsid sleep &`, `nohup … &` and `cmd &` lived on as the agent uid beside the next turn. Built: the command's environment holds `FACTORY_COMMAND=<id>`, which every descendant inherits, whatever session or group it moves to. When `timeout` exits, the verb freezes (SIGSTOP) and then kills (SIGKILL) every process of the agent uid whose `/proc/<pid>/environ` holds the marker, until a scan finds none. Root may read another uid's environment only with `CAP_SYS_PTRACE`, which a Docker container drops, so the verb first drops to the agent's uid and gid; it has no root work left at that point. A process the command did not start carries no marker and is never touched, so a Lens read beside it lives on. The boundary is the environment, not a cgroup: a process that clears its environment (`env -i`) or makes itself non-dumpable escapes it. A person or a turn's agent could do that on purpose, and neither gains a privilege by it. `stop-command` still exits 0 when such a process runs, and a build tool that clears its environment would escape by accident. Tracked in [#57](https://github.com/ski043/marshal-factory-v2/issues/57). Acceptance: `driver/bin/exec-command.test.ts` "nothing the command started outlives it, in any session or group, and an agent process it did not start lives on" (`red-exec-command-f1-f2.txt`).
- **Secrets are scrubbed before the display marks and cuts (F3).** `sanitizeDisplay` turned a zero-width or bidi character inside a token into `⟦U+200B⟧`, which split the token, and it cut a line at 2 000 characters before a PEM `BEGIN` past that column was seen. Built: `cleanText` in `sanitize.ts` removes escapes and controls, runs `scrubText`, then marks and cuts. `scrubText` matches every shape on the text and on the text with its invisible characters removed, maps the second set of matches back, and redacts the union, so `X⟦U+200B⟧sk-ant-…` and `sk-ant-AB⟦U+200B⟧CD…` are both redacted whole. `endsInsidePem` reads text the same way. `scrubLines` (the Lens) and the Lens's single fields use `cleanText`, so the Lens has the same fix. A key on one stream redacts the other stream's lines: a line one stream releases while the other is inside a key, counting a `BEGIN` still in the other's unfinished line, is redacted whole, and so is a line one stream was still holding while the other was inside a key, even if that key closed before the line ended. Bugbot on #54 found that the first version, one PEM state shared by both streams, let a held line through once the other stream's END closed the state (`red-bugbot-pem-streams.txt`). A line dropped past the 16 000-character hold keeps its last 256 characters, so a `BEGIN` in the dropped part, even split across exec chunks, still redacts the lines after it. `PEM_BLOCK` is private again. The `secret_in_command` refusal uses the same `scrubText`, so a key with a zero-width character inside it is refused too. Acceptance: `workflows/command/output.test.ts`, which ports the verifier's fuzz cases, and `core/sanitize.test.ts` (`red-scrub-f3.txt`). The verifier's own fuzz script, pointed at the new `output.ts`, reports 2 785 cases and 0 leaks (`green-verifier-fuzz.txt`).
- **`input.json` (F4).** §6.5's sentence said root's reading of every `input.json` was a reason not to run as root. The file is 0644, so the agent uid reads it too; the sentence now says so. It stays 0644. Its token is revoked when its turn ends (`closeLlmAccess`), a command never runs beside a live turn, and during a turn the agent holds its own token in its environment (`ANTHROPIC_AUTH_TOKEN`), which any process of the same uid can read through `/proc`. A 0600 file would protect nothing that uid cannot already read.
- **A refused command is not an unpushed edit (F5).** It never ran, so `commandsOf` no longer counts it, and a hand back after it writes no steer quoting it. Acceptance: `core/commands.test.ts` "a refused command never ran …".
- **A command's text and every activity detail are display-sanitized (F6).** The page's fold shows `sanitizeDisplay(text)`, and `activityOf` sanitizes each detail, so a bidi override in a command, a steer or a note reads as a marker. The stored text is unchanged, since it is what runs. Acceptance: `web/live/timeline.test.ts` "a command's text is display-sanitized …", `events/activity.test.ts` (`red-display-command-text.txt`).
- **Not fixed: the timeout clock (F7).** `commandOutcomeOf` measures from before `execStream`, which includes the driver bundle's install check, so a command killed at 137 shortly before the wall can read `timeout`. Only the label is affected.
- **Live re-check (2026-11-30).** `factory-workflows` ran 712725c (`wfv-dc6l2ae8bjmc738bsakg`), then eea787a (`wfv-dc6l3lm7bikc73eppsmg`), and returned to main at 01e546b (`wfv-dc6l62mc6qcc73cjlfvg`). `factory-web` stayed on main; no migration. Commands went through `smokeCommand` on job B (`dashboard:fbf00428…`, failed, sandbox `sbx-18p4gdc6jddp7lnhs73fbv72g` kept), so no new job, PR or merge. Root `ps` came from `render sandboxes exec`. The outputs are under `/tmp/swarm-p3-9-fix/live/` on the owner's machine.
  - Survivors at a normal exit: `setsid sleep 3101 &`, `nohup sleep 3102 &` and `sleep 3103 &` ran (inside the command, 3101 had its own session, sid 859), the command ended `ok`, and root `ps` showed none of them. At the wall: `setsid sleep 3151 &`, `nohup sleep 3152 &`, then `sleep 200` ended `timeout`, exit 124, and root `ps` showed no `sleep`. An agent-uid `setsid sleep 3161` started by root outside any command lived through a command that ran `setsid sleep 3162 &`, and 3162 did not.
  - A killed driver verb, on 712725c: root SIGKILLed the verb of `echo first; setsid sleep 3111 &; sleep 3112`. Render's exec answered -1, and the task recorded `exit_nonzero`, exit -1, while 3111 (its own session) and 3112 ran on. That is F1 again, through a path the first fix missed. `driver stop-command` run by hand as root then exited 0, and root `ps` showed neither. Fixed in eea787a: the task stops every command before its end. The same case on eea787a: the verb was killed at 10:38:10, the task logged "the command's exec ended without its exit; it is stopped and ends lost" at 10:38:11 and then recorded `lost`, and root `ps` at 10:38:14 showed neither `sleep 3131` nor its `setsid sleep 3132`.
  - A killed task: `smokeCommand` with `crashAt: after-output-commit@seq1` on `echo first; setsid sleep 3141 &; sleep 3142`. The task SIGKILLed itself at 10:38:47. At 10:38:49 root `ps` showed the verb, `timeout`, 3142 and 3141, and at 10:38:56 the command read `running`, so the box stayed held. The reactor logged "reactor ended a command whose run is over without its end" at 10:39:10 after its stop, the command read `lost`, and root `ps` at 10:39:20 showed no `sleep`.
  - `/opt/factory/commands` is `root:700` and holds one marker per command, the stopped ones included.

**P3-10 (2026-11-30).**

- **The crash suite is one table.** `apps/workflows/src/crash-suite.test.ts` (real Postgres, `FakeGitHub`, a Render fake keyed by task key) kills each Phase 3 point through the production hooks (`jobCrashAt`, `commandKillAt(parseCommandKill(spec))`, with `process.kill` turned into a throw), runs the step again to convergence, and ends every row in one check of the whole world: one PR per branch, one comment per marker, at most one merge PUT per PR, one `attempt.started` per attempt, and per command one `runCommand` start, at most one `command.started` and `command.ended`, and gapless output. `ROWS` is a `Record` over the Phase 3 crash points (`JOB_CRASH_POINTS` less an explicit Phase 2 list, plus `COMMAND_CRASH_POINTS`, plus the crash between the close and `openAttempt` and a deploy in the middle of `runCommand`), and `WEB` is a `Record` over the Phase 3 intent kinds, so a new point or intent does not compile without a row. A web row is the Web Service dying after the commit and before the reply: the browser presses again with the same request id (the same item key for dismiss). A crash inside the intent's transaction is simulated by a test-only proxy on `db.transaction` that throws before the commit, because production has no seam. Each command row also asserts that the command was stopped in its sandbox before `lost` was recorded (P3-9's fix round). Red proofs (`/tmp/swarm-p3-10/red-*.txt`): a marker lookup that never matches turns `after-close-comment` red, an `end_lost_command` that starts the run again turns the four command rows red, a `recordDriver` without its key lookup turns `hand_back` red, and a dummy crash point fails to compile.
- **`smokeTakeover` stays two presses, and the scenario is a sequence.** The P3-10 entry names `smokeTakeover` "steer, take over, run a command, hand back and merge as one run". Built: none. A run that waits for the merge would hold a Workflow task through two model turns and CI. The live run pressed each step through the existing ops tasks (`smokeControl`, `smokeTakeover`, `smokeCommand`), which call `submitIntent` as the bound owner, the page's path.
- **`smokeRetry` takes a crash point.** `crashAt` (one of `JOB_CRASH_POINTS`) rides on the intent's kick under the kick's own key, so the reactor run that performs the close is the one that dies. Render's retries carry it too and die at the same point; the next wake converges. Acceptance: `ops/smoke-retry.test.ts` (`red-smoke-retry-crashat.txt`).
- **The docs.** `architecture.md` describes takeover (§5.5), Retry job (§5.6), `runCommand` (§5.1), the `Lens` and `exec-command` (§6.2), and the derived inbox and activity log (§4), and drops `takeover_by`, `inbox_items`, `activity_log`, the takeover lease and the watchdog. Each Phase 2 line in Invariants carries a pointer to this document, and `tests/docs-links.test.ts` holds the anchors (`red-docs-links.txt`). The PRD's sandbox, Diff, takeover, hand back and activity lines say what was built.
- **Live check (2026-11-30), on 6f2d8ee.** The code under test is p3-9 at 6f2d8ee; p3-10 added only docs, tests and the `smokeRetry` crash point. Both services ran 289d430 (web `dep-dc6ki25g1s2s73csmgr0`, workflows `wfv-dc6ki27f3r2c73acvq00`), then workflows ran 282d407 (`wfv-dc6kngeq1p3s73duta8g`, and `wfv-dc6kq32jnfac73ak4640` released in the middle of a command). Both returned to main at 01e546b (web `dep-dc6ku7mc6qcc73cj2bvg`, workflows `wfv-dc6ku7l6e07s73ea8sdg`). Production autonomy is `auto`. Outputs are under `/tmp/swarm-p3-10/` on the owner's machine. P3-9 moved to acb2ace after this run, so the acceptance and the command crash points ran again on the final head (the next bullet).
  - **PRD acceptance 5, job A (`dashboard:9714c6aa-0bae-485c-aca8-0e346d4cd03f`).** The owner plays the member. Filed 10:03:04.2 (turn 1 `start`, done 10:03:27.3). Steered 10:03:41.0 ("Make it six lines: the sixth line names the largest sea on Earth."); the turn had ended, so the steer became turn 2 (`changes`, 10:03:42.1). Taken over 10:03:49.8 while turn 2 ran: `runCommand` answered `turn_live`, turn 2 ended done at 10:03:59.6, and its PR, demo #187 at dbf21da, opened while held. CI passed on dbf21da and nothing merged while held (#187 open at 10:06:10). Commands, each `ok`, exit 0: `bun install && bun test` (`cmd_5w2voohrsgqnnejmg5xnmvel`, 7 pass, 0 fail), `git status --short; git diff --stat` (`cmd_a4lad6ymnzcuvpdnwkafg6qa`, which showed that `bun install` had touched `bun.lock`), and the edit (`cmd_pzkd7glzajjqfvti6ohq7bv4`), which restored `bun.lock` and appended "7. Edited by the owner through the Command box." Handed back with no note at 10:06:11.97: one transaction wrote `driver.changed` and the fixed steer quoting the commands, and turn 3 (`changes`, 10:06:13.4 to 10:06:29.1) pushed e2ec36c. The App merged #187 at 10:07:05Z at e2ec36c (merge commit a830588), with `test` green, and main's `notes/p3-10-acceptance.txt` ends with line 7. The job is `merged`. The activity log lists filed, steered, took over, three `ran_command`, handed back and the steer, each by `ski043`.
  - **Job B (`dashboard:e03ebe66-24b6-48fb-96ae-397ec1b39dd0`, demo #188), the live crash points.** Taken over at `pr` with a not-confident assessment. `before-exec` (`cmd_dtec7jxre3jtrtbaqtawlaey`): `lost` with no output, one run attempt, and a later `cat` showed the command's marker file was never written. `after-output-commit@seq3` (`cmd_m227s5d6qtoa3hsuyzsyccf3`): `lost` with exactly `line 1` to `line 3` stored, one run attempt; the command itself finished in the sandbox (the Proven versus assumed row above). `after-exit` (`cmd_5ik7gikmkkw75572s4dcanq5`, `exit 3`): `lost`, exit code not recorded, one run attempt, and its marker file holds one line. A deploy in the middle of `runCommand` (`cmd_qiklvturmajt2ber3c6sunif`): ended `ok`, exit 0, 12 ticks in order, one attempt. Then a stop (`failed` by 10:18:23) and `smokeRetry` with `after-close-comment` at 10:18:31: the reactor started `close_pr`, posted the superseded comment and was killed; Render's three retries were killed at the same point; a wake at 10:24:06 ran effect attempt 2, which found the comment by its marker and closed #188 at 10:24:11. #188 has one superseded comment and one status comment, and attempt 2's first turn was requested at 10:24:12.0. Attempt 2 was stopped (`control-stop-a2:<job>`), and its PR #189 was closed by hand.
  - **Not run live.** `before-github-merge` ran live in P3-8, and the crash suite covers it. The web rows are covered by the suite only.
- **Live re-check (2026-11-30), on p3-9 acb2ace.** Both services ran 239ea18, this branch rebased onto acb2ace (web `dep-dc6lfb7f3r2c73affe10`, workflows `wfv-dc6lfb49v7es73djga90`, and `wfv-dc6lknk9v7es73djvp7g` released in the middle of a command). Both returned to main at 01e546b (web `dep-dc6lm5ff3r2c73ag1mhg`, workflows `wfv-dc6lm5ec6qcc73cl1hl0`). Outputs are under `/tmp/swarm-p3-10/r2/`.
  - **PRD acceptance 5, job A2 (`dashboard:faffb2c7-c0c5-42c4-999e-6ef6d7c96508`).** Filed 11:04:41.1. Steered 11:04:48.5 ("Make it six lines: the sixth line names the longest river on Earth."), applied inside turn 1 as a steer prompt at 11:04:50.6. Taken over 11:04:53.2 while turn 1 ran (`runCommand` answered `turn_live`). Turn 1 ended done at 11:05:05.5, and demo #190 opened while held at 5d5b1f3, with `test` green and no merge. `bun install && bun test; git checkout -- bun.lock` (`cmd_fflh3q7gp4ksp6bql3nrhb33`) ended `ok`, 7 pass. The edit (`cmd_unkqbje7qcig3e4bdxow6ofr`) appended line 7 and ended `ok`. Handed back with no note at 11:06:37.96: the fixed steer became turn 2 (11:06:39.4 to 11:06:55.2), which pushed 13d765e. The App merged #190 at 11:07:26Z at 13d765e (merge commit 1283e02), and main's `notes/p3-10-acceptance-2.txt` ends with line 7. The job is `merged`. The activity log lists filed, steered, took over, two `ran_command`, handed back and the steer, each by `ski043`.
  - **Job B2 (`dashboard:5d08f2bc-86f6-4b7e-8f3c-7799f2e3a932`, demo #191, sandbox `sbx-18p4gdc6libqjnfac73am4uc0`), the command crash points.** Taken over at `pr`; after each case a root `ps` through `render sandboxes exec` looked for survivors. `before-exec` (`cmd_yvig7l42seiu2c7u753yhsl7`): `lost` with no output, one run attempt, the marker file never written, no process left. `after-output-commit@seq3` (`cmd_a4ifi4j4lju7jeetbb3rnfvk`, with `setsid sleep 3201 &`): `lost` with exactly `line 1` to `line 3`, one run attempt, about 78 s from the press to `lost`; the loop wrote all six lines before the reactor's stop, and the `setsid sleep 3201` was gone. `after-exit` (`cmd_v6hulv5pm654ohsihif2fpkp`, `setsid sleep 3202 &` then `exit 3`): `lost`, exit not recorded, one run attempt, one line in its marker file, no `sleep 3202`. A deploy in the middle (`cmd_m6cleqwu5d4hjzickikvmhpc`): the run started 11:13:26.4 on the old version, the new one was released at 11:13:34.8, and the run completed `ok`, exit 0, with 12 ticks and one attempt at 11:14:29.8. A killed root verb (`cmd_w4nvgxpnt3xz73nmmgu5e3yr`, `echo first; setsid sleep 3211 &; sleep 3212`): root `pkill -9` of the `exec-command` verb at 11:14:52.6; the task logged "the command's exec ended without its exit; it is stopped and ends lost" (exit -1) at 11:14:54 and recorded `lost` with `first`; root `ps` at 11:15:07 showed neither sleep. B2 was stopped (`failed` by 11:15:21) and #191 closed by hand.
- **The site header fits 390 px.** Below `sm`, Activity, GitHub App and Sign out show an icon with an `aria-label`, and the brand does not wrap. At 390 px the page measured 452 px wide with Sign out off screen, and now measures 390 px.
- **Screenshots and video are local.** `/tmp/swarm-p3-10/review-01` to `review-13` and `review.mp4` (69 s) come from a local `next dev` against a local Postgres. The presses were made in the page. The reactor (`advanceJob`) and `runCommand` ran locally against `FakeGitHub`, fed with the live run's command output; the agent's turns, PR results and checks were recorded through the real writers. SHAs other than dbf21da and e2ec36c come from the fake.
- **Integration with P3-3 (2026-11-30).** #45 carries P3-4 to P3-10, and main carried P3-2 and P3-3 (#42). Main was merged into #45 with a merge commit. Three files conflicted. `page.tsx` keeps P3-4's `requirePrincipal` and `ActorNamesProvider` and P3-3's `?tab=`. `job-live.tsx`'s header keeps the driver bar, the merge panel, Retry, Attempts and the job controls, and the page body is `JobTabs`. This document keeps every reconciliation entry of both sides in unit order.
  - **Five tabs.** `JOB_TABS` is Timeline, Diff, Files, Command and Activity, so `?tab=command` and `?tab=activity` open them. Command and Activity render from the feed, read nothing from the sandbox, and stay live. Diff and Files still read on open and on Refresh only. The timeline still follows new rows only while its tab is open. `tabs.test.tsx` holds the order, that Command and Activity read nothing while Diff reads once on open, and that a typed command survives a visit to another tab.
  - **The Command tab stays mounted.** `TabsContent` keeps it mounted, so a typed command and a press waiting for its feed event survive a tab switch. `tabs.test.tsx` "a command typed but not run survives a visit to another tab" fails without `keepMounted`.
  - **The Command tab always shows the box.** As a section, `CommandBox` rendered nothing for a merged job with no commands. A tab with nothing in it reads as broken, so the tab shows the disabled box with `jobActions`' reason, "The job is merged, so its sandbox takes no more commands." `command-box.test.tsx` "a merged job's Command tab keeps the box, disabled, with the reason".
  - **The Activity tab lists every row.** The section showed five rows and "Show all". The tab has the page to itself, so it lists every row, newest first, and says "No activity yet." when there is none.
  - **Below `sm` the tabs show their icons.** Five labelled tabs measured 470 px wide at a 390 px viewport, past the page edge. Below `sm` each tab shows its icon, and its label stays as the tab's accessible name. At 390 px every tab's page measured 390 px wide (`/tmp/swarm-p3-int/`, local).
  - **Retry PR names a hold.** `retryPr` in `jobs/retry-pr.ts` read a `held_by` refusal as "This job has no such turn." It now says who holds the job, as the other controls do. Bugbot found it on 693f8de. `retry-pr.test.ts` "retryPr while another person holds the job says so, records nothing and starts nothing" fails without the change. `retryRevert` needs no such case, because `jobActions` never answers `held_by` for it.
  - **Live check (2026-11-30).** Both services ran 693f8de (web `dep-dc6pda61egvs73d0qno0`, workflows `wfv-dc6pda61egvs73d0qnqg`) and returned to main at 30cc1a2 (web `dep-dc6pimbrjlhs73ea3i5g`, workflows `wfv-dc6pime1egvs73d1as6g`). A one-off job on factory-web wrote a ten-minute session for the bound owner, called the deployed site with its signed cookie, and deleted the session at the end. On smoke job `dashboard:48e2208a-9e28-42f4-b2fc-9a2c3939a49e` (demo #193), `take_over` and `run_command` (`git status --short && ls`) went through `submitIntent` with the web's task starter, and the command ended `ok` with the new file in its output. The job page with no tab and with each `?tab=` answered 200, rendered the five tabs, and selected the named tab. The Lens answered ok for diff (403 ms, one file), the work tree (446 ms, 58 entries) and `README.md` (614 ms). The job and activity streams answered 200, `/activity` listed the command, and the page with no session answered 307 to `/sign-in`. The job was stopped and #193 closed by hand. An earlier smoke job, demo #192, merged on its own before the check, and its page rendered the five tabs with the merged Command reason.

**Inbox age (2026-11-30, operator decision).** The inbox hides a `failed` item once its failing move is more than 7 days old. P3-7 left the age to the operator, and the operator chose 7 days for `failed` only.
- **One rule, one clock.** `INBOX_FAILED_MAX_AGE_MS` in `core/inbox.ts` is 7 days. `inboxItemOf(card, now)` returns no `failed` item when `now - stageAt` is greater than it, and `dismissibleItemOf` follows, so the job page offers no Dismiss for an item the inbox does not show. Retry stays. The list and the badge still call `inboxOf` with the same `now`, so they agree as an item crosses the age.
- **The candidate filter stays wider than `inboxItemOf`.** `listBoard`'s older-job filter takes a `failed` job only when `stage_at >= now - INBOX_FAILED_MAX_AGE_MS`, with the `now` that `inboxItemOf` then reads. node-postgres truncates `stage_at` to milliseconds, so a row the filter leaves out never has an item. The 200 newest jobs are read as before, so the board still shows an old failed job among them. An older failed job with no other item is no longer read, which shrinks the board payload (issue #53, N3).
- **The server HTML asks with the read's clock.** `useNow` is null on the server, and the inbox asked with `new Date(0)`, so the server HTML listed and counted every aged failed job among the 200 newest, and they dropped out once the client clock started. The layout now reads the board with one `readAt`, and `BoardProvider` carries it, so the inbox list and the badge ask with `readAt` until the client clock starts. A `held_idle` hold now shows in the server HTML too. Bugbot found it on a97496f. `web/components/inbox/inbox-ssr.test.tsx` fails without the change.
- Acceptance: `core/inbox.test.ts` "a failed item leaves the inbox and the badge once its failing move is older than INBOX_FAILED_MAX_AGE_MS, and Retry stays on the card" and "questions, reviews, failed reverts, idle and held_idle items never age out". `db/board.test.ts` "listBoard holds every older job with an inbox item, and leaves out a failed job past INBOX_FAILED_MAX_AGE_MS, so the inbox and its badge match an unlimited read" holds a failed job at exactly the age, and fails if the filter uses `>`.

## Next implementation step

Phase 3 is built once #45 lands. It carries the P3-4 to P3-10 stack, merged with main's P3-2 and P3-3 (#42). P3-10's live check ran PRD acceptance 5 on the demo repo (Implementation reconciliation, P3-10).

Phase 4 starts with the other three harnesses, as architecture §12 row R3 names them: run spike R3 for Codex, Cursor and Grok headless in a job sandbox (new, load, cancel, MCP injection and usage), and R8 for each one's egress hosts, before any adapter code depends on the answers.
