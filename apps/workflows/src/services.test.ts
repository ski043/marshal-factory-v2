import { TurnId } from "@factory/core";
import { sealingKeysFrom, storedGitHubApp } from "@factory/db";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { noCrash } from "./turn/crash";
import { jobEgress, llmBaseUrl, prSecrets, withPrDeps, withTurnDeps } from "./services";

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

test("prSecrets adds the job's provider credential by the driver's rule: a key whole, a login file's long strings", () => {
  const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "k".repeat(32) });
  const turn = TurnId.parse("turn_aaaaaaaaaaaaaaaaaaaaaaaa");
  const named = (secrets: ReturnType<typeof prSecrets>) => secrets.flatMap((secret) => ("value" in secret ? [[secret.name, secret.value]] : []));
  expect(named(prSecrets(keys, turn, { provider: "codex", secret: { method: "api_key", apiKey: "sk-test-p4-5-000000000000" } }))).toContainEqual(["the Codex credential", "sk-test-p4-5-000000000000"]);
  const login = JSON.stringify({ tokens: { access_token: "at-0000000000000000000000", refresh_token: "rt-0000000000000000000000", account: "short" } });
  const fromLogin = named(prSecrets(keys, turn, { provider: "grok", secret: { method: "subscription", authFile: login } })).filter(([name]) => name === "the Grok Build credential");
  expect(fromLogin.map(([, value]) => value)).toEqual(["at-0000000000000000000000", "rt-0000000000000000000000"]);
  expect(named(prSecrets(keys, turn)).map(([name]) => name), "a Claude job adds nothing").toEqual(["ANTHROPIC_AUTH_TOKEN"]);
});
