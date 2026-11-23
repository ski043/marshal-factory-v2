import { Render } from "@renderinc/sdk";
import { task } from "@renderinc/sdk/workflows";

console.log("spike workflow boot", { bun: typeof (globalThis as any).Bun !== "undefined" ? (globalThis as any).Bun.version : null, node: process.version, socket: process.env.RENDER_SDK_SOCKET_PATH ?? null });

export const ping = task({ name: "ping" }, async (_ctx, x: unknown) => ({ x, runtime: typeof (globalThis as any).Bun !== "undefined" ? `bun ${(globalThis as any).Bun.version}` : `node ${process.version}` }));

export const sleepy = task({ name: "sleepy", timeoutSeconds: 900 }, async (_ctx, sec: number) => {
  await new Promise((r) => setTimeout(r, sec * 1000));
  return { slept: sec };
});

export const spawner = task({ name: "spawner" }, async (ctx, slug: string) => {
  const r = await new Render().workflows.startTask(`${slug}/ping`, ["from-inside-" + ctx.metadata.taskRunId]);
  return { parent: ctx.metadata.taskRunId, child: r.taskRunId };
});
