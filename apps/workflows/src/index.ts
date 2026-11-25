import { task } from "@renderinc/sdk/workflows";
import { runBuildBaseSnapshot } from "./base-snapshot";

task({ name: "ping", plan: "starter" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));

task({ name: "buildBaseSnapshot", plan: "starter", timeoutSeconds: 3_600 }, () => runBuildBaseSnapshot());
