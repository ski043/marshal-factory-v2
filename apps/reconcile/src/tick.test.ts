import type { TaskStarter } from "@factory/core";
import { expect, test } from "bun:test";
import { tick } from "./tick";

test("every tick in one UTC minute starts the same reconcile run, with that minute as its input", async () => {
  const starts: { task: string; args: unknown[]; key: string }[] = [];
  const tasks: TaskStarter = {
    start: async (task, args, key) => (starts.push({ task, args, key }), { runId: "trn-1" }),
    status: async () => "running",
    cancel: async () => "canceled" as const,
  };
  expect(await tick(tasks, new Date("2026-11-26T10:07:00.200Z"))).toEqual({ at: "2026-11-26T10:07:00.000Z", runId: "trn-1" });
  await tick(tasks, new Date("2026-11-26T10:07:59.900Z"));
  expect(starts).toEqual([
    { task: "reconcile", args: [{ at: "2026-11-26T10:07:00.000Z" }], key: "reconcile:2026-11-26T10:07:00.000Z" },
    { task: "reconcile", args: [{ at: "2026-11-26T10:07:00.000Z" }], key: "reconcile:2026-11-26T10:07:00.000Z" },
  ]);
});
