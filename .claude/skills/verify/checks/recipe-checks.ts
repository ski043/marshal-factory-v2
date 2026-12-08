import { AttemptNumber, checksKey, JobId, parseRecipe, RECIPE_PATH, shortSha } from "@factory/core";
import { checksSandboxNameOf, recipeHashOf } from "@factory/db";
import { renderTasks } from "@factory/sandbox";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const TURN_BUDGET_MS = 600_000;
const db = join(import.meta.dir, "../scripts/db.sh");
const suffix = randomUUID().slice(0, 6);
// Shorter than the 40 characters logExcerpt redacts by shape, so only the value redaction can hide it.
const VALUE = `vfy-${randomUUID().slice(0, 8)}`;

/** LocalSandboxApi runs setup and checks on this machine, so the recipe only writes inside its checkout and prints. */
const RECIPE = {
  setup: ["echo checked > checks-marker.txt"],
  checks: { test: "test -f checks-marker.txt", lint: 'echo "lint saw $API_TOKEN"; exit 1' },
  env: [{ name: "API_TOKEN", purpose: "Printed by the lint check on purpose.", required: true }],
} as const;
const repo = `acme/checks-${suffix}`;

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};

function runEnv(): Record<string, string> {
  const file = join(process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current"), "env");
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]));
}

async function reloadUntil(page: Page, path: string, target: Locator, what: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto(path);
    if (await target.isVisible()) return;
    if (Date.now() > deadline) throw new Error(`${path} never showed ${what}`);
    await Bun.sleep(1_000);
  }
}

const parsed = parseRecipe(JSON.stringify(RECIPE));
if (!parsed.ok) throw new Error(`the check's recipe must parse: ${parsed.error}`);
const short = recipeHashOf(parsed.recipe).slice(0, 12);
const env = runEnv();
const served = await serveFakeGitHub({ [repo]: { installation: 7, files: { "README.md": "checks\n", [RECIPE_PATH]: JSON.stringify(RECIPE) } } });
const dashboard = await openDashboard("recipe-checks");
const { page, note, capture } = dashboard;

try {
  await page.goto("/repos");
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  const row = page.getByRole("list", { name: "Registered repositories" }).getByRole("listitem", { name: repo, exact: true });
  await reloadUntil(page, "/repos", row.getByText(`Recipe ${short}.`), `Recipe ${short}.`);
  const secrets = page.getByRole("region", { name: `Secrets of ${repo}` });
  await secrets.getByLabel(`Value of API_TOKEN of ${repo}`, { exact: true }).fill(VALUE);
  await secrets.getByRole("button", { name: `Save API_TOKEN of ${repo}` }).click();
  await page.getByRole("status").getByText(`API_TOKEN saved for ${repo}.`).waitFor();
  note({ step: "repo added with its recipe and API_TOKEN saved", repo, short });

  await page.goto("/");
  await page.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await page.getByRole("textbox", { name: "Task" }).fill(`verify checks ${new Date().toISOString()}`);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = JobId.parse(decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? ""));
  const timeline = page.getByRole("list", { name: "Timeline" });
  await timeline.getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  note({ step: "turn 1 ended in the scratch workspace", job });

  const key = await rows(`select key from jobs where id = '${job}'`);
  const sha = (await $`git -C ${join(env.FACTORY_LOCAL_SANDBOX_ROOT ?? "", "workspace", key)} rev-parse HEAD`.text()).trim();
  const attempt = AttemptNumber.parse(1);
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  const tasks = renderTasks(env.RENDER_API_KEY ?? "local-dev", env.FACTORY_WORKFLOW_SLUG ?? "local", { localDev: true });
  // A scratch workspace never opens a PR, so the reactor never reaches start_checks: the check starts the task under the reactor's key.
  const { runId } = await tasks.start("runChecks", [{ job, attempt, sha }], checksKey(job, attempt, sha));
  note({ step: "started runChecks at the scratch head", sha, runId, key: checksKey(job, attempt, sha) });
  const deadline = Date.now() + 180_000;
  while ((await rows(`select count(*) from events where type = 'checks.finished' and stream = 'attempt:${job}#1'`)) !== "1") {
    check(Date.now() < deadline, `no checks.finished for ${job} within 3 minutes; status ${await tasks.status(runId)}`);
    await Bun.sleep(1_000);
  }

  await page.goto(`/jobs/${encodeURIComponent(job)}`);
  const panel = page.getByRole("region", { name: "Recipe checks" });
  await panel.getByText(`Checks failed at ${shortSha(sha)}: 1/2 passed`).waitFor({ timeout: 30_000 });
  await panel.getByRole("listitem").filter({ hasText: "Tests" }).getByText("passed", { exact: false }).waitFor();
  await panel.getByLabel("Lint output").getByText("lint saw [redacted]").waitFor();
  check(!(await page.content()).includes(VALUE), "the job page holds the secret value");
  await capture("01-job-page-checks", "main");
  await timeline.getByText(`Checks failed at ${shortSha(sha)}: 1/2 passed.`).waitFor();
  await capture("02-timeline-checks-row", "main");
  note({ step: "the PR stage panel and the timeline show each check and the scrubbed lint tail" });

  await page.goto("/");
  const card = page.locator(`[data-job="${job}"]`);
  await card.getByText(`Checks failed at ${shortSha(sha)} · 1/2 checks`).waitFor({ timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();
  await capture("03-board-card-evidence", "main");
  note({ step: "the board card shows evidenceLine" });

  const payload = JSON.parse(await rows(`select payload::text from events where type = 'checks.finished' and stream = 'attempt:${job}#1'`)) as { sha: string; producer: string; checks: { name: string; passed: boolean; outputTail: string }[]; error: string | null };
  check(payload.sha === sha && payload.producer === "runner" && payload.error === null, `checks.finished reads ${JSON.stringify(payload)}`);
  check(JSON.stringify(payload.checks.map((c) => [c.name, c.passed])) === JSON.stringify([["test", true], ["lint", false]]), `the checks read ${JSON.stringify(payload.checks)}`);
  check((await rows(`select count(*) from events where payload::text like '%${VALUE}%'`)) === "0", "an event holds the secret value");
  const evidence = await rows(`select evidence::text from jobs where id = '${job}'`);
  check(evidence.includes(`"sha": "${sha}"`), `jobs.evidence reads ${evidence}`);
  const name = checksSandboxNameOf(job, attempt, sha);
  const sandboxDir = join(env.FACTORY_LOCAL_SANDBOX_ROOT ?? "", "sandboxes");
  const live = existsSync(sandboxDir) ? readdirSync(sandboxDir).filter((file) => readFileSync(join(sandboxDir, file), "utf8").includes(`"${name}"`)) : [];
  check(live.length === 0, `the checks sandbox ${name} is still listed: ${live.join(", ")}`);
  note({ step: "event, projection and sandbox", payload, evidence: JSON.parse(evidence), sandbox: name, liveEntries: live.length });

  await Bun.write(join(dashboard.evidence, "db-job.txt"), await $`${db} job ${job}`.text());
  const repeats = (await $`${db} cursors ${job}`.text()).trim();
  check(repeats === "", `stream versions repeat for ${job}:\n${repeats}`);
  const rebuild = await $`${db} rebuild-check`.nothrow().quiet();
  await Bun.write(join(dashboard.evidence, "rebuild-check.txt"), rebuild.stdout.toString() + rebuild.stderr.toString());
  check(rebuild.exitCode === 0, `rebuild-check exited ${rebuild.exitCode}`);
  note({ step: "projections equal a replay", rebuildExit: rebuild.exitCode });

  await page.goto("/repos");
  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} disabled.`).waitFor();
  console.log(JSON.stringify({ ok: true, job, sha, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
