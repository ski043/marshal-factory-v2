import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { recipeHashOf } from "@factory/db";
import { $ } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const TURN_BUDGET_MS = 600_000;
const db = join(import.meta.dir, "../scripts/db.sh");
const suffix = randomUUID().slice(0, 6);
const VALUES = { token: `vfy-tok-${randomUUID()}`, echoed: `vfy-ech-${randomUUID()}` } as const;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * LocalSandboxApi runs setup on this machine, so the recipes only compare, print or fail. The first compares a hash, so
 * the stored recipe never holds the value and the database search below can expect no hit at all.
 */
const RECIPES = {
  ok: {
    setup: [`test "$(printf %s "$API_TOKEN" | shasum -a 256 | cut -d' ' -f1)" = ${sha256(VALUES.token)}`, "echo matched > secret-marker.txt"],
    checks: {},
    env: [{ name: "API_TOKEN", purpose: "Calls the test API.", required: true }],
  },
  echoes: { setup: ['echo "the token is $API_TOKEN"; exit 1'], checks: {}, env: [{ name: "API_TOKEN", purpose: "Printed on purpose.", required: true }] },
  missing: { setup: ["echo should-not-run > secret-marker.txt"], checks: {}, env: [{ name: "MISSING_TOKEN", purpose: "Never saved.", required: true }] },
} as const;
const repos = { ok: `acme/secrets-ok-${suffix}`, echoes: `acme/secrets-echo-${suffix}`, missing: `acme/secrets-missing-${suffix}` } as const;
const shortOf = (recipe: object) => {
  const parsed = parseRecipe(JSON.stringify(recipe));
  if (!parsed.ok) throw new Error(`the check's recipe must parse: ${parsed.error}`);
  return recipeHashOf(parsed.recipe).slice(0, 12);
};

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};
const holdsNoValue = (text: string, where: string) => {
  for (const value of Object.values(VALUES)) check(!text.includes(value), `${where} holds a secret value`);
};

async function reloadUntil(page: Page, path: string, target: Locator, what: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto(path);
    if (await target.isVisible()) return;
    if (Date.now() > deadline) throw new Error(`${path} never showed ${what}`);
    await Bun.sleep(1_000);
  }
}

const served = await serveFakeGitHub(Object.fromEntries(Object.entries(RECIPES).map(([kind, recipe]) => [repos[kind as keyof typeof repos], { installation: 7, files: { "README.md": "secrets check\n", [RECIPE_PATH]: JSON.stringify(recipe) } }])));
const dashboard = await openDashboard("secrets");
const { page, note, capture } = dashboard;
const rowOf = (repo: string) => page.getByRole("list", { name: "Registered repositories" }).getByRole("listitem", { name: repo, exact: true });
const secretsOf = (repo: string) => page.getByRole("region", { name: `Secrets of ${repo}` });

async function addRepo(repo: string, short: string) {
  await page.goto("/repos");
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  await reloadUntil(page, "/repos", rowOf(repo).getByText(`Recipe ${short}.`), `Recipe ${short}.`);
}

async function saveSecret(repo: string, name: string, value: string) {
  await page.goto("/repos");
  await secretsOf(repo).getByLabel(`Value of ${name} of ${repo}`, { exact: true }).fill(value);
  await secretsOf(repo).getByRole("button", { name: `Save ${name} of ${repo}` }).click();
  await page.getByRole("status").getByText(`${name} saved for ${repo}.`).waitFor();
  check(!page.url().includes(value) && !decodeURIComponent(page.url()).includes(value), "the redirect URL holds the value");
}

async function startJob(repo: string, task: string): Promise<string> {
  await page.goto("/");
  await page.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
}

const setUpPayload = (job: string) => rows(`select payload::text from events where type = 'workspace.set_up' and stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${job}')`);

async function proveLog(job: string, name: string) {
  await Bun.write(join(dashboard.evidence, `db-job-${name}.txt`), await $`${db} job ${job}`.text());
  const repeats = (await $`${db} cursors ${job}`.text()).trim();
  check(repeats === "", `stream versions repeat for ${job}:\n${repeats}`);
}

try {
  for (const kind of Object.keys(RECIPES) as (keyof typeof RECIPES)[]) await addRepo(repos[kind], shortOf(RECIPES[kind]));
  const okSecrets = secretsOf(repos.ok);
  await okSecrets.getByRole("listitem", { name: "API_TOKEN" }).getByText("Missing", { exact: true }).waitFor();
  await okSecrets.getByText("Missing required: API_TOKEN.").waitFor();
  await capture("01-secrets-missing", "main");
  note({ step: "each repo's Secrets section lists its recipe's env names, API_TOKEN missing" });

  await saveSecret(repos.ok, "API_TOKEN", VALUES.token);
  const value = okSecrets.getByLabel(`Value of API_TOKEN of ${repos.ok}`, { exact: true });
  check((await value.getAttribute("type")) === "password", "the value field is not a password field");
  check((await value.inputValue()) === "", "the value field still holds the value after Save");
  await okSecrets.getByRole("listitem", { name: "API_TOKEN" }).getByText("Set", { exact: true }).waitFor();
  check(!(await okSecrets.getByText("Missing required").isVisible()), "the section still says API_TOKEN is missing");
  const savedAria = await capture("02-secret-saved", "main");
  holdsNoValue(savedAria, "the ARIA snapshot after Save");
  holdsNoValue(await page.content(), "the page HTML after Save");
  await page.goto("/repos");
  holdsNoValue(await page.content(), "/repos reloaded");
  holdsNoValue(await capture("03-repos-reloaded", "main"), "the ARIA snapshot of /repos reloaded");
  await saveSecret(repos.echoes, "API_TOKEN", VALUES.echoed);
  note({ step: "saved both secrets; the page shows Set and never a value", url: page.url() });

  const timeline = page.getByRole("list", { name: "Timeline" });
  const okJob = await startJob(repos.ok, `verify secrets ok ${new Date().toISOString()}`);
  await timeline.getByText("Ran the repository's setup.").waitFor({ timeout: 120_000 });
  await timeline.getByText("Turn 1 started").waitFor({ timeout: 60_000 });
  await capture("04-secret-setup-ran", "main");
  check((await setUpPayload(okJob)) === '{"ok": true}', `the ok job's setup reads ${await setUpPayload(okJob)}`);
  await timeline.getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  holdsNoValue(await page.content(), "the ok job page");
  note({ step: "setup compared API_TOKEN's hash and passed; the turn ran", job: okJob });
  await proveLog(okJob, "ok");

  const echoJob = await startJob(repos.echoes, `verify secrets echo ${new Date().toISOString()}`);
  await timeline.getByText("Setup failed: a setup command failed (exit 20).").waitFor({ timeout: 120_000 });
  const log = page.getByLabel("Setup log");
  await log.getByText("the token is [redacted]").waitFor();
  holdsNoValue((await log.textContent()) ?? "", "the setup excerpt");
  holdsNoValue(await page.content(), "the echo job page");
  holdsNoValue(await capture("05-echo-redacted", "main"), "the echo job's ARIA snapshot");
  note({ step: "a setup that prints the secret shows [redacted]", job: echoJob, payload: JSON.parse(await setUpPayload(echoJob)) });
  await proveLog(echoJob, "echo");

  const missingJob = await startJob(repos.missing, `verify secrets missing ${new Date().toISOString()}`);
  await timeline.getByText("Setup failed: required secrets are not saved: MISSING_TOKEN.").waitFor({ timeout: 120_000 });
  await timeline.getByText("Turn 1 ended: the repository's setup failed").waitFor({ timeout: 60_000 });
  await capture("06-missing-secret", "main");
  const missingPayload = JSON.parse(await setUpPayload(missingJob)) as { exit_code: number | null; step: string };
  check(missingPayload.exit_code === null && missingPayload.step === "required secrets are not saved: MISSING_TOKEN", `the missing job's setup reads ${JSON.stringify(missingPayload)}`);
  const started = await rows(`select count(*) from events where type = 'turn.started' and stream = (select 'attempt:' || id || '#' || attempt from jobs where id = '${missingJob}')`);
  check(started === "0", `the missing job started ${started} turns`);
  note({ step: "a missing required secret fails setup before it runs, naming it", job: missingJob, payload: missingPayload });
  await proveLog(missingJob, "missing");

  await page.goto("/inbox");
  await page.getByRole("region", { name: "Inbox items" }).getByRole("listitem").filter({ hasText: repos.missing }).getByText("The repository's setup failed: required secrets are not saved: MISSING_TOKEN.").waitFor({ timeout: 30_000 });
  holdsNoValue(await page.content(), "/inbox");
  await capture("07-inbox", "main");
  await page.goto("/");
  holdsNoValue(await page.content(), "the board");
  holdsNoValue(await capture("08-board", "main"), "the board's ARIA snapshot");
  note({ step: "the Inbox names the missing secret; the board and Inbox hold no value" });

  const tables = (await rows("select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1")).split("\n");
  const hits: string[] = [];
  for (const table of tables) {
    for (const [name, secret] of Object.entries(VALUES)) {
      const n = await rows(`select count(*) from "${table}" t where t::text like '%${secret}%'`);
      if (n !== "0") hits.push(`${table}: ${n} rows hold ${name}`);
    }
  }
  const sealed = await rows(`select repo || '|' || name || '|' || left(sealed, 3) from repo_secrets where repo in ('${repos.ok}', '${repos.echoes}') order by 1`);
  await Bun.write(join(dashboard.evidence, "db-search.txt"), `${tables.length} tables searched\n${hits.join("\n") || "no table holds a value"}\n${sealed}\n`);
  check(hits.length === 0, `the database holds a value: ${hits.join("; ")}`);
  check(sealed === `${repos.echoes}|API_TOKEN|v2.\n${repos.ok}|API_TOKEN|v2.`, `repo_secrets reads ${sealed}`);
  note({ step: "no table holds either value as text; repo_secrets holds sealed v2 values", tables: tables.length });

  await page.goto("/repos");
  await secretsOf(repos.echoes).getByRole("button", { name: `Delete API_TOKEN of ${repos.echoes}` }).click();
  await page.getByRole("status").getByText(`API_TOKEN deleted from ${repos.echoes}.`).waitFor();
  await secretsOf(repos.echoes).getByRole("listitem", { name: "API_TOKEN" }).getByText("Missing", { exact: true }).waitFor();
  await capture("09-secret-deleted", "main");
  check((await rows(`select count(*) from repo_secrets where repo = '${repos.echoes}'`)) === "0", "the deleted secret's row remains");
  note({ step: "Delete removes the secret, and the section says it is missing again" });

  const owner = await rows("select 'user:' || id from users where github_login = 'octocat'");
  const secretFacts = await rows(`select type || '|' || (payload->>'by') || '|' || (payload->>'name') from events where stream = 'repo:${repos.echoes}' and type like 'repo.secret_%' order by seq`);
  check(secretFacts === `repo.secret_saved|${owner}|API_TOKEN\nrepo.secret_removed|${owner}|API_TOKEN`, `the repo stream of ${repos.echoes} reads:\n${secretFacts}`);
  const eventHits = await Promise.all(Object.values(VALUES).map((secret) => rows(`select count(*) from events e where e::text like '%${secret}%'`)));
  await Bun.write(
    join(dashboard.evidence, "db-secret-facts.txt"),
    `${await $`${db} sql ${`select stream, type, payload from events where type like 'repo.secret_%' and stream in ('repo:${repos.ok}', 'repo:${repos.echoes}') order by seq`}`.text()}events holding a value: ${eventHits.join(", ")}\n`,
  );
  check(eventHits.every((n) => n === "0"), `events hold a secret value after save and delete: ${eventHits.join(", ")}`);
  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  check(activity.some((line) => line.startsWith(`octocat saved a secret of ${repos.echoes}`)), "/activity has no row for the save");
  check(activity.some((line) => line.startsWith(`octocat removed a secret of ${repos.echoes}`)), "/activity has no row for the delete");
  check(activity.includes("API_TOKEN"), "/activity does not name the secret");
  holdsNoValue(await page.content(), "/activity");
  await capture("10-activity", "main");
  note({ step: "save and delete each appended one fact naming the owner and the secret; no event holds a value", facts: secretFacts.split("\n") });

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
  console.log(JSON.stringify({ ok: true, okJob, echoJob, missingJob, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
