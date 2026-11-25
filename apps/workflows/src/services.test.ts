import { storedGitHubApp } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { noCrash } from "./turn/crash";
import { jobEgress, llmBaseUrl, withPrDeps, withTurnDeps } from "./services";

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
      FACTORY_PUBLIC_URL: "https://factory.test",
      FACTORY_ENCRYPTION_KEY: "k".repeat(32),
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

test("job sandboxes reach the model through the factory's proxy, not api.anthropic.com", () => {
  const base = llmBaseUrl("https://factory-web.onrender.com");
  expect(base).toBe("https://factory-web.onrender.com/api/llm");
  expect(jobEgress(base)).toEqual({ type: "allow-list", hosts: ["factory-web.onrender.com", "registry.npmjs.org", "github.com", "codeload.github.com"] });
});

test("the Workflow service needs the proxy's public URL, not the Anthropic key", async () => {
  const env = { DATABASE_URL: "postgres://x", RENDER_API_KEY: "rnd_x", ANTHROPIC_API_KEY: "sk-ant-x", FACTORY_ENCRYPTION_KEY: "k".repeat(32) };
  await expect(withTurnDeps({ crash: noCrash }, async () => {}, env)).rejects.toThrow("FACTORY_PUBLIC_URL");
});
