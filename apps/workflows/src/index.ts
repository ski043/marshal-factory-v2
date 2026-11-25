import { TurnId } from "@factory/core";
import { reviveTurn } from "@factory/db";
import { task } from "@renderinc/sdk/workflows";
import { z } from "zod";
import { runBuildBaseSnapshot } from "./base-snapshot";
import { auditTurn } from "./ops/audit";
import { ControlInput, controlTurn } from "./ops/control";
import { SmokeInput, smokeTurn } from "./ops/smoke";
import { OpenPrInput, openPr } from "./pr/open-pr";
import { withPrDeps, withTurnDeps } from "./services";
import { noCrash, parseSelfKill, selfKillAt } from "./turn/crash";
import { runTurn } from "./turn/run-turn";

task({ name: "ping", plan: "starter" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));

task({ name: "buildBaseSnapshot", plan: "starter", timeoutSeconds: 3_600 }, () => runBuildBaseSnapshot());

const RunOps = z.strictObject({ crashAt: z.string(), workspace: z.literal("scratch") }).partial().optional();

task({ name: "runTurn", plan: "starter", timeoutSeconds: 4 * 3_600, retry: { maxRetries: 6, waitDurationMs: 5_000, backoffScaling: 2 } }, (ctx, turnId: string, ops?: unknown) => {
  const { crashAt, workspace } = RunOps.parse(ops) ?? {};
  return withTurnDeps({ crash: crashAt ? selfKillAt(parseSelfKill(crashAt)) : noCrash, ...(workspace ? { workspace } : {}) }, (deps) => runTurn(deps, TurnId.parse(turnId), ctx.metadata.taskRunId ?? "local"));
});

task({ name: "reviveTurn", plan: "starter" }, (_ctx, turnId: string) => withTurnDeps({ crash: noCrash }, (deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", plan: "starter", timeoutSeconds: 1_800, retry: { maxRetries: 4, waitDurationMs: 10_000, backoffScaling: 2 } }, (_ctx, input: unknown) => withPrDeps((deps) => openPr(deps, OpenPrInput.parse(input))));

task({ name: "smokeTurn", plan: "starter" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeTurn(deps.db, deps.tasks, SmokeInput.parse(input))));

task({ name: "auditTurn", plan: "starter", timeoutSeconds: 600 }, (_ctx, turnId: string, opts?: unknown) =>
  withTurnDeps({ crash: noCrash }, (deps) => auditTurn(deps, TurnId.parse(turnId), z.strictObject({ terminate: z.boolean() }).partial().parse(opts ?? {}))),
);

task({ name: "controlTurn", plan: "starter", timeoutSeconds: 900 }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => controlTurn(deps, ControlInput.parse(input))));
