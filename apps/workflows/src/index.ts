import { randomUUID } from "node:crypto";
import { RETRY, TASK_TIMEOUT_SECONDS, TurnId } from "@factory/core";
import { beginTaskAttempt, revivePr, reviveTurn } from "@factory/db";
import { task } from "@renderinc/sdk/workflows";
import { z } from "zod";
import { runBuildBaseSnapshot } from "./base-snapshot";
import { auditTurn } from "./ops/audit";
import { configureWebhook } from "./ops/configure-webhook";
import { ConnectSlackInput, connectSlack } from "./ops/connect-slack";
import { controlRequest, controlTurn } from "./ops/control";
import { FollowUpInput, smokeFollowUp } from "./ops/follow-up";
import { ObservePrInput, observePrOps } from "./ops/observe-pr";
import { AnswerInput, ControlOpsInput, JobStateInput, jobState, smokeAnswer, smokeControl } from "./ops/question";
import { SmokeInput, smokeTurn } from "./ops/smoke";
import { SmokeCommandInput, smokeCommand } from "./ops/smoke-command";
import { SmokeInboxInput, smokeInbox } from "./ops/smoke-inbox";
import { SmokeRetryInput, smokeRetry } from "./ops/smoke-retry";
import { SmokeTakeoverInput, smokeTakeover } from "./ops/smoke-takeover";
import { SpikeCloseInput, spikeClose } from "./ops/spike-close";
import { SpikeLensInput, spikeLens } from "./ops/spike-lens";
import { SpikeRevertInput, spikeRevert } from "./ops/spike-revert";
import { ConnectLoginInput, connectLogin } from "./connect/login";
import { commandKillAt, noCommandCrash, parseCommandKill } from "./command/crash";
import { RunChecksInput, runChecks } from "./checks/run-checks";
import { RunCommandInput, runCommand } from "./command/run-command";
import { AdvanceInput, advanceJob } from "./job/advance-job";
import { jobCrashAt, noJobCrash } from "./job/crash";
import { OpenPrInput, openPr } from "./pr/open-pr";
import { ReconcileInput, reconcile } from "./reconcile/reconcile";
import { SlackSyncInput, slackSync } from "./slack/slack-sync";
import { SyncRepoInput, syncRepo } from "./repo/sync-repo";
import { withChecksDeps, withCommandDeps, withConfigureWebhookDeps, withConnectSlackDeps, withGitHubApp, withSlackSyncDeps, withIngestDeps, withJobDeps, withPrDeps, withLoginDeps, withReconcileDeps, withSpikeLensDeps, withSyncRepoDeps, withTurnDeps, withWarmBuildDeps } from "./services";
import { IngestSourceInput, ingestSource } from "./sources/ingest-source";
import { PollSourcesInput, pollSources } from "./sources/poll-sources";
import { BuildWarmSnapshotInput, buildWarmSnapshot } from "./warm/build-warm-snapshot";
import { noCrash, parseSelfKill, selfKillAt } from "./turn/crash";
import { runTurn } from "./turn/run-turn";

task({ name: "ping", plan: "starter" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));

task({ name: "buildBaseSnapshot", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.buildBaseSnapshot, retry: RETRY.buildBaseSnapshot }, (ctx) => runBuildBaseSnapshot(ctx.metadata.taskRunId ?? `local:${randomUUID()}`));

const RunOps = z.strictObject({ crashAt: z.string(), workspace: z.literal("scratch") }).partial().optional();

task({ name: "runTurn", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runTurn, retry: RETRY.runTurn }, (ctx, turnId: string, ops?: unknown) => {
  const { crashAt, workspace } = RunOps.parse(ops) ?? {};
  const options = { crash: crashAt ? selfKillAt(parseSelfKill(crashAt)) : noCrash, ...(workspace ? { workspace } : {}) };
  return withTurnDeps(options, async (deps) => runTurn(deps, TurnId.parse(turnId), await beginTaskAttempt(deps.db, "runTurn", ctx.metadata.taskRunId)));
});

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withTurnDeps({ crash: noCrash }, (deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "revivePr", plan: "starter" }, (_ctx, turnId: string) => withTurnDeps({ crash: noCrash }, (deps) => revivePr(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.openPr, retry: RETRY.openPr }, (ctx, input: unknown) =>
  withPrDeps(async (deps) => openPr(deps, OpenPrInput.parse(input), await beginTaskAttempt(deps.db, "openPr", ctx.metadata.taskRunId))),
);

task({ name: "advanceJob", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.advanceJob, retry: RETRY.advanceJob }, (ctx, input: unknown) => {
  const parsed = AdvanceInput.parse(input);
  return withJobDeps(ctx.metadata.taskRunId ?? `local:${randomUUID()}`, parsed.ops?.crashAt ? jobCrashAt(parsed.ops.crashAt) : noJobCrash, (deps) => advanceJob(deps, parsed));
});

const CommandOps = z.strictObject({ crashAt: z.string() }).partial().optional();

task({ name: "runCommand", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runCommand, retry: RETRY.runCommand }, (_ctx, input: unknown, ops?: unknown) => {
  const { crashAt } = CommandOps.parse(ops) ?? {};
  return withCommandDeps(crashAt ? commandKillAt(parseCommandKill(crashAt)) : noCommandCrash, (deps) => runCommand(deps, RunCommandInput.parse(input)));
});

task({ name: "runChecks", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.runChecks, retry: RETRY.runChecks }, (ctx, input: unknown) =>
  withChecksDeps(() => {}, async (deps) => runChecks(deps, RunChecksInput.parse(input), await beginTaskAttempt(deps.db, "runChecks", ctx.metadata.taskRunId))),
);

task({ name: "reconcile", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.reconcile, retry: RETRY.reconcile }, (_ctx, input: unknown) =>
  withReconcileDeps((deps) => reconcile(deps, ReconcileInput.parse(input))),
);

task({ name: "slackSync", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.slackSync, retry: RETRY.slackSync }, (ctx, input: unknown) =>
  withSlackSyncDeps(ctx.metadata.taskRunId ?? `local:${randomUUID()}`, (deps) => slackSync(deps, SlackSyncInput.parse(input))),
);

task({ name: "ingestSource", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.ingestSource, retry: RETRY.ingestSource }, (_ctx, input: unknown) =>
  withIngestDeps((deps) => ingestSource(deps, IngestSourceInput.parse(input))),
);

task({ name: "pollSources", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.pollSources, retry: RETRY.pollSources }, (_ctx, input: unknown) =>
  withIngestDeps((deps) => pollSources(deps, PollSourcesInput.parse(input))),
);

task({ name: "smokeTurn", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeTurn(deps.db, deps.tasks, SmokeInput.parse(input), deps.maxRunning)));

task({ name: "smokeFollowUp", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeFollowUp(deps.db, deps.tasks, FollowUpInput.parse(input), deps.maxRunning)));

task({ name: "auditTurn", plan: "starter", timeoutSeconds: 600 }, (_ctx, turnId: string, opts?: unknown) =>
  withTurnDeps({ crash: noCrash }, (deps) => auditTurn(deps, TurnId.parse(turnId), z.strictObject({ terminate: z.boolean() }).partial().parse(opts ?? {}))),
);

task({ name: "controlTurn", plan: "starter", timeoutSeconds: 900 }, (ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => controlTurn(deps, controlRequest(ctx, input))));

task({ name: "jobState", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => jobState(deps.db, JobStateInput.parse(input), deps.maxRunning)));

task({ name: "smokeAnswer", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeAnswer(deps.db, deps.tasks, AnswerInput.parse(input))));

task({ name: "smokeControl", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeControl(deps.db, deps.tasks, ControlOpsInput.parse(input))));

task({ name: "observePr", plan: "starter" }, (_ctx, input: unknown) => withGitHubApp((app) => observePrOps(app, ObservePrInput.parse(input))));

task({ name: "spikeRevert", plan: "starter", timeoutSeconds: 300 }, (_ctx, input: unknown) => withGitHubApp((app) => spikeRevert(app, SpikeRevertInput.parse(input))));

task({ name: "smokeRetry", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeRetry(deps.db, deps.tasks, SmokeRetryInput.parse(input))));

task({ name: "smokeInbox", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeInbox(deps.db, SmokeInboxInput.parse(input))));

task({ name: "smokeTakeover", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeTakeover(deps.db, deps.tasks, SmokeTakeoverInput.parse(input))));

task({ name: "smokeCommand", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeCommand(deps.db, deps.tasks, SmokeCommandInput.parse(input))));

task({ name: "spikeClose", plan: "starter", timeoutSeconds: 300 }, (_ctx, input: unknown) => withGitHubApp((app) => spikeClose(app, SpikeCloseInput.parse(input))));

task({ name: "spikeLens", plan: "starter", timeoutSeconds: 2_700 }, (_ctx, input: unknown) => withSpikeLensDeps((deps) => spikeLens(deps, SpikeLensInput.parse(input))));

task({ name: "configureWebhook", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.configureWebhook, retry: RETRY.configureWebhook }, () =>
  withConfigureWebhookDeps((deps) => configureWebhook(deps)),
);

task({ name: "connectSlack", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectSlack, retry: RETRY.connectSlack }, (_ctx, input: unknown) =>
  withConnectSlackDeps((deps) => connectSlack(deps, ConnectSlackInput.parse(input))),
);

task({ name: "connectLogin", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectLogin, retry: RETRY.connectLogin }, (_ctx, input: unknown) =>
  withLoginDeps((deps) => connectLogin(deps, ConnectLoginInput.parse(input))),
);

task({ name: "syncRepo", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.syncRepo, retry: RETRY.syncRepo }, (_ctx, input: unknown) =>
  withSyncRepoDeps((deps) => syncRepo(deps, SyncRepoInput.parse(input))),
);

task({ name: "buildWarmSnapshot", plan: "starter", timeoutSeconds: TASK_TIMEOUT_SECONDS.buildWarmSnapshot, retry: RETRY.buildWarmSnapshot }, (ctx, input: unknown) =>
  withWarmBuildDeps(ctx.metadata.taskRunId ?? `local:${randomUUID()}`, (deps) => buildWarmSnapshot(deps, BuildWarmSnapshotInput.parse(input))),
);
