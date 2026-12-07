import { BaseSnapshotBuildId, ProvisionHash, type SetupStepId, type SetupStepState } from "@factory/core";
import { createDatabase, recordDelivery, saveGitHubApp, schema, sealingKeysFrom, setWebhookSecret } from "@factory/db";
import { parseDelivery } from "@factory/github";
import { sql } from "drizzle-orm";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const runDir = process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current");
const env = Object.fromEntries(
  readFileSync(join(runDir, "env"), "utf8")
    .split("\n")
    .flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])),
);
if (!env.DATABASE_URL) throw new Error(`${runDir}/env has no DATABASE_URL`);
const database = createDatabase(env.DATABASE_URL, 2);
const keys = sealingKeysFrom(env);
const WEBHOOK_SECRET = "verify-setup";

const [seeded] = (await database.db.execute<{ count: number }>(sql`select (select count(*) from github_app) + (select count(*) from jobs) + (select count(*) from base_snapshots) as count`)).rows;
if (Number(seeded?.count) !== 0) throw new Error("the setup check needs a fresh run: down.sh, then up.sh, then run it before any other check");

const dashboard = await openDashboard("setup");
const { page, note, capture } = dashboard;

async function statesOnSetup(): Promise<Record<SetupStepId, SetupStepState>> {
  await page.goto("/setup");
  const rows = await page.locator("[data-step]").evaluateAll((items) => items.map((item) => [item.getAttribute("data-step"), item.getAttribute("data-state")]));
  return Object.fromEntries(rows) as Record<SetupStepId, SetupStepState>;
}

function expectStates(step: string, actual: Record<string, string>, expected: Record<SetupStepId, SetupStepState>) {
  note({ step, states: actual });
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${step}: expected ${JSON.stringify(expected)}, page shows ${JSON.stringify(actual)}`);
}

function signedPush() {
  const body = JSON.stringify({ ref: "refs/heads/main", after: "f".repeat(40), repository: { full_name: env.FACTORY_DEMO_REPO, default_branch: "main" } });
  const signature = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`;
  const parsed = parseDelivery(new Headers({ "x-github-event": "push", "x-github-delivery": randomUUID(), "x-hub-signature-256": signature }), new TextEncoder().encode(body), WEBHOOK_SECRET);
  if (parsed.kind !== "ok") throw new Error(`the seeded delivery was refused with ${parsed.status}`);
  return parsed.delivery;
}

const FRESH = { sign_in: "done", passkey: "coming", github_app: "todo", install_app: "todo", provider: "done", base_snapshot: "todo", repo: "done", first_job: "todo" } as const;

try {
  await page.goto("/");
  const homeLine = page.getByRole("link", { name: "Open the setup checklist" });
  await homeLine.waitFor();
  note({ step: "home line", remaining: await page.locator("main [data-setup-remaining]").getAttribute("data-setup-remaining") });
  await capture("01-home-fresh", "main");
  await homeLine.click();
  await page.waitForURL(/\/setup$/);
  expectStates("fresh", await statesOnSetup(), FRESH);
  await capture("02-setup-fresh");

  await page.goto("/connect");
  await page.getByRole("link", { name: "Setup" }).click();
  await page.waitForURL(/\/setup$/);
  note({ step: "header link reaches /setup", ok: true });

  await database.db.insert(schema.baseSnapshots).values({
    id: BaseSnapshotBuildId.parse(`base_${randomUUID()}`),
    provisionHash: ProvisionHash.parse(randomBytes(32).toString("hex")),
    status: "failed",
    error: "verify: seeded failure",
    finishedAt: sql`now()`,
  });
  const failed = await statesOnSetup();
  expectStates("base snapshot failed", failed, FRESH);
  const failedDetail = await page.locator('[data-step="base_snapshot"]').innerText();
  if (!failedDetail.includes("The last build failed")) throw new Error(`base snapshot step reads ${failedDetail}`);
  await capture("03-setup-base-failed");

  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(`verify setup ${new Date().toISOString()}`);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  note({ step: "filed the first job through the form", job: decodeURIComponent(page.url().split("/").at(-1) ?? "") });
  const deadline = Date.now() + 120_000;
  let afterJob = await statesOnSetup();
  while (afterJob.base_snapshot !== "done" && Date.now() < deadline) {
    await page.waitForTimeout(2_000);
    afterJob = await statesOnSetup();
  }
  expectStates("job filed, base snapshot ready", afterJob, { ...FRESH, base_snapshot: "done", first_job: "done" });
  await capture("04-setup-job-filed");

  await saveGitHubApp(
    database.db,
    keys,
    { appId: 1, slug: "marshal-factory-verify", htmlUrl: "https://github.com/apps/marshal-factory-verify", ownerLogin: "octocat", clientId: "Iv1.verify" },
    { clientSecret: "verify", webhookSecret: null, privateKey: "verify" },
  );
  await setWebhookSecret(database.db, keys, WEBHOOK_SECRET);
  expectStates("app created, secret stored", await statesOnSetup(), { ...FRESH, github_app: "done", base_snapshot: "done", first_job: "done" });
  const webhookDetail = await page.locator('[data-step="install_app"]').innerText();
  if (!webhookDetail.includes("Tick Active")) throw new Error(`install step reads ${webhookDetail}`);
  await capture("05-setup-secret-stored");

  await recordDelivery(database.db, signedPush(), new Date());
  expectStates("first delivery", await statesOnSetup(), { ...FRESH, github_app: "done", install_app: "done", base_snapshot: "done", first_job: "done" });
  const summary = await page.locator("[data-setup-remaining]").getAttribute("data-setup-remaining");
  if (summary !== "0") throw new Error(`setup reports ${summary} steps left`);
  await capture("06-setup-complete");

  await page.goto("/");
  await page.getByRole("button", { name: "Start job" }).waitFor();
  if ((await page.getByRole("link", { name: "Open the setup checklist" }).count()) !== 0) throw new Error("the home page still links to setup after every step is done");
  await capture("07-home-complete", "main");
  note({ step: "home hides the setup line once complete", ok: true });
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await database.end();
}
