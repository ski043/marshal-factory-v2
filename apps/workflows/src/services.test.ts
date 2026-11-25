import { storedGitHubApp } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { noCrash } from "./turn/crash";
import { withPrDeps, withTurnDeps } from "./services";

describeDb("a task on a database its code has not migrated yet", () => {
  let database: TestDatabase;
  let env: Record<string, string>;

  beforeEach(async () => {
    database = await freshDatabase({});
    env = {
      DATABASE_URL: database.url,
      RENDER_API_KEY: "rnd_test",
      RENDER_WORKSPACE_ID: "tea-test",
      RENDER_SANDBOX_GROUP_ID: "sbg-test",
      FACTORY_WORKFLOW_SLUG: "factory-workflows-test",
      ANTHROPIC_API_KEY: "sk-test",
    };
  });
  afterEach(async () => {
    await database?.drop();
  });

  test("runTurn sees the schema its code expects", async () => {
    expect(await withTurnDeps({ crash: noCrash }, (deps) => storedGitHubApp(deps.db), env)).toBeNull();
  });

  test("openPr sees the schema its code expects", async () => {
    expect(await withPrDeps((deps) => storedGitHubApp(deps.db), env)).toBeNull();
  });
});
