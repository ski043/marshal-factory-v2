import { task } from "@renderinc/sdk/workflows";

task({ name: "ping", plan: "starter" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));
