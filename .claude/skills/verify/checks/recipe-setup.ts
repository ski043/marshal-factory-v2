import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { recipeHashOf } from "@factory/db";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const TURN_BUDGET_MS = 600_000;
const db = join(import.meta.dir, "../scripts/db.sh");
const suffix = randomUUID().slice(0, 6);
const MARKER = "setup-marker.txt";

/** LocalSandboxApi runs setup on this machine, so both recipes only write inside the job's scratch checkout or print. */
const RECIPES = {
  ok: { setup: [`echo verify-setup > ${MARKER}`, `pwd >> ${MARKER}`], checks: {} },
  fails: { setup: ["echo installing", "echo 'npm ERR! verify boom' >&2; exit 1", `echo never > ${MARKER}`], checks: {} },
} as const;
const repos = { ok: `acme/setup-ok-${suffix}`, fails: `acme/setup-fails-${suffix}` } as const;
const shortOf = (recipe: object) => {
  const parsed = parseRecipe(JSON.stringify(recipe));
  if (!parsed.ok) throw new Error(`the check's recipe must parse: ${parsed.error}`);
  return recipeHashOf(parsed.recipe).slice(0, 12);
};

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

const served = await serveFakeGitHub({
  [repos.ok]: { installation: 7, files: { "README.md": "setup check\n", [RECIPE_PATH]: JSON.stringify(RECIPES.ok) } },
  [repos.fails]: { installation: 7, files: { "README.md": "setup check\n", [RECIPE_PATH]: JSON.stringify(RECIPES.fails) } },
});
const dashboard = await openDashboard("recipe-setup");
const { page, note, capture } = dashboard;

async function addRepo(repo: string, short: string) {
  await page.goto("/repos");
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  const row = page.getByRole("list", { name: "Registered repositories" }).getByRole("listitem", { name: repo });
  await reloadUntil(page, "/repos", row.getByText(`Recipe ${short}.`), `Recipe ${short}.`);
}

async function startJob(repo: string, task: string): Promise<string> {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
}

async function proveLog(job: string, name: string) {
  await Bun.write(join(dashboard.evidence, `db-job-${name}.txt`), await $`${db} job ${job}`.text());
  const repeats = (await $`${db} cursors ${job}`.text()).trim();
  check(repeats === "", `stream versions repeat for ${job}:\n${repeats}`);
}

try {
  const okShort = shortOf(RECIPES.ok);
  const failsShort = shortOf(RECIPES.fails);
  await addRepo(repos.ok, okShort);
  await addRepo(repos.fails, failsShort);
  await capture("01-repos-with-recipes", "main");
  note({ step: "both repos read", ok: okShort, fails: failsShort });

  const timeline = page.getByRole("list", { name: "Timeline" });
  const okJob = await startJob(repos.ok, `verify setup ok ${new Date().toISOString()}`);
  await timeline.getByText(`Pinned the repository's recipe ${okShort} for this attempt.`).waitFor({ timeout: 60_000 });
  await timeline.getByText("Ran the repository's setup.").waitFor({ timeout: 120_000 });
  await timeline.getByText("Turn 1 started").waitFor({ timeout: 60_000 });
  await capture("02-setup-ran-turn-started", "main");
  const key = await rows(`select key from jobs where id = '${okJob}'`);
  const marker = join(runEnv().FACTORY_LOCAL_SANDBOX_ROOT ?? "", "workspace", key, MARKER);
  check(existsSync(marker), `setup wrote no ${marker}`);
  const markerText = readFileSync(marker, "utf8");
  check(markerText.startsWith("verify-setup\n") && markerText.trim().endsWith(`/workspace/${key}`), `the marker reads ${JSON.stringify(markerText)}`);
  const order = await rows(
    `select string_agg(type, ',' order by stream_version) from events where stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${okJob}') and type in ('sandbox.reserved','workspace.prepared','workspace.set_up','turn.started')`,
  );
  check(order === "sandbox.reserved,workspace.prepared,workspace.set_up,turn.started", `the attempt's setup facts read ${order}`);
  note({ step: "setup ran before the turn", job: okJob, marker, markerText, order });
  await timeline.getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  await capture("03-ok-turn-ended", "main");
  await proveLog(okJob, "ok");

  const failJob = await startJob(repos.fails, `verify setup fails ${new Date().toISOString()}`);
  await timeline.getByText("Setup failed: a setup command failed (exit 20).").waitFor({ timeout: 120_000 });
  const log = page.getByLabel("Setup log");
  await log.getByText("npm ERR! verify boom").waitFor();
  check((await log.textContent())?.includes("== setup 2 exited 1") ?? false, "the excerpt does not name the failing command's exit");
  await timeline.getByText("Turn 1 ended: the repository's setup failed").waitFor({ timeout: 60_000 });
  await capture("04-setup-failed-job-page", "main");
  const failed = await rows(`select stage || '|' || coalesce(stage_event_id, '-') from jobs where id = '${failJob}'`);
  check(failed.startsWith("failed|turn_failed:"), `the failing job reads ${failed}`);
  const payload = await rows(`select payload::text from events where type = 'workspace.set_up' and stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${failJob}')`);
  const outcome = await rows(`select payload->>'outcome' from events where type = 'turn.ended' and stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${failJob}')`);
  const started = await rows(`select count(*) from events where type = 'turn.started' and stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${failJob}')`);
  check(outcome === "failed_setup" && started === "0", `the failing turn ended ${outcome} with ${started} turn.started`);
  check(!existsSync(join(runEnv().FACTORY_LOCAL_SANDBOX_ROOT ?? "", "workspace", await rows(`select key from jobs where id = '${failJob}'`), MARKER)), "setup ran past its failing command");
  note({ step: "failed setup fails the job", job: failJob, stage: failed, outcome, payload: JSON.parse(payload) });
  await proveLog(failJob, "fails");

  await page.goto("/inbox");
  const items = page.getByRole("region", { name: "Inbox items" });
  await items.getByRole("listitem").filter({ hasText: repos.fails }).getByText("The repository's setup failed: a setup command failed (exit 20).").waitFor({ timeout: 30_000 });
  await capture("05-inbox-failed-setup", "main");
  note({ step: "the Inbox names the failed setup" });

  const rebuild = await $`${db} rebuild-check`.nothrow().quiet();
  await Bun.write(join(dashboard.evidence, "rebuild-check.txt"), rebuild.stdout.toString() + rebuild.stderr.toString());
  check(rebuild.exitCode === 0, `rebuild-check exited ${rebuild.exitCode}`);
  note({ step: "projections equal a replay", rebuildExit: rebuild.exitCode });

  for (const repo of Object.values(repos)) {
    await page.goto("/repos");
    await page.getByRole("button", { name: `Disable ${repo}` }).click();
    await page.getByRole("status").getByText(`${repo} disabled.`).waitFor();
  }
  note({ step: "disabled the check's repos, so the New job form defaults to the demo repo again for later checks" });
  console.log(JSON.stringify({ ok: true, okJob, failJob, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
