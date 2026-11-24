import { describe, expect, test } from "bun:test";
import { ESLint } from "eslint";

const eslint = new ESLint({ cwd: `${import.meta.dir}/..` });

const coreErrors = async (code: string, file = "packages/core/src/probe.ts") => {
  const [result] = await eslint.lintText(code, { filePath: file });
  return (result?.messages ?? []).filter((m) => m.ruleId?.startsWith("no-restricted")).map((m) => m.ruleId);
};

describe("packages/core import boundary", () => {
  test.each([
    ['import { readFileSync } from "node:fs";\nexport const x = readFileSync;', "no-restricted-imports"],
    ['import pg from "pg";\nexport const x = pg;', "no-restricted-imports"],
    ['import { sql } from "drizzle-orm";\nexport const x = sql;', "no-restricted-imports"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "no-restricted-imports"],
    ['export { x } from "../../db/src/index";', "no-restricted-imports"],
    ['export const x = () => import("node:fs");', "no-restricted-syntax"],
    ["export const x = process.env.HOME;", "no-restricted-globals"],
    ['export const x = Buffer.from("a");', "no-restricted-globals"],
  ])("refuses %p", async (code, rule) => {
    expect(await coreErrors(code)).toEqual([rule]);
  });

  test("allows zod and sibling modules", async () => {
    expect(await coreErrors('import { z } from "zod";\nimport { STAGES } from "./stages";\nexport const x = [z, STAGES];')).toEqual([]);
  });

  test("lets core tests import bun:test, and nothing else outside core", async () => {
    expect(await coreErrors('import { test } from "bun:test";\nexport const x = test;', "packages/core/src/probe.test.ts")).toEqual([]);
    expect(await coreErrors('import pg from "pg";\nexport const x = pg;', "packages/core/src/probe.test.ts")).toEqual(["no-restricted-imports"]);
  });

  test("applies only to packages/core", async () => {
    expect(await coreErrors('import pg from "pg";\nexport const x = pg;', "packages/db/src/probe.ts")).toEqual([]);
  });
});

describe("packages/events import boundary", () => {
  const eventsErrors = (code: string, file = "packages/events/src/probe.ts") => coreErrors(code, file);

  test.each([
    ['import pg from "pg";\nexport const x = pg;', "no-restricted-imports"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "no-restricted-imports"],
    ['import { readFileSync } from "node:fs";\nexport const x = readFileSync;', "no-restricted-imports"],
    ["export const x = process.env.HOME;", "no-restricted-globals"],
  ])("refuses %p", async (code, rule) => {
    expect(await eventsErrors(code)).toEqual([rule]);
  });

  test("allows zod, @factory/core and sibling modules", async () => {
    expect(await eventsErrors('import { z } from "zod";\nimport { Stage } from "@factory/core";\nimport { clip } from "./limits";\nexport const x = [z, Stage, clip];')).toEqual([]);
  });
});

describe("packages/driver boundaries", () => {
  test.each([
    ['import { append } from "@factory/db";\nexport const x = append;', "packages/driver/src/bin/probe.ts"],
    ['import { SandboxClient } from "@factory/sandbox";\nexport const x = SandboxClient;', "packages/driver/src/bin/probe.ts"],
    ['import type { Db } from "@factory/db";\nexport type X = Db;', "packages/driver/src/report-mcp/probe.ts"],
    ['import { follow } from "./bin/follow";\nexport const x = follow;', "packages/driver/src/host.ts"],
  ])("refuses %p in %p", async (code, file) => {
    expect(await coreErrors(code, file)).toEqual(["no-restricted-imports"]);
  });

  test("lets the sandbox side import events and core, and the host import protocol and sandbox", async () => {
    expect(await coreErrors('import { parseLine } from "@factory/events";\nimport { TurnId } from "@factory/core";\nexport const x = [parseLine, TurnId];', "packages/driver/src/bin/probe.ts")).toEqual([]);
    expect(await coreErrors('import { turnPaths } from "./protocol";\nimport { SandboxClient } from "@factory/sandbox";\nexport const x = [turnPaths, SandboxClient];', "packages/driver/src/host.ts")).toEqual([]);
  });
});
