import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { createDatabase, recipeHashOf } from "@factory/db";
import { $ } from "bun";
import { sql as raw } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const db = join(import.meta.dir, "../scripts/db.sh");
const runDir = process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current");
const env = Object.fromEntries(
  readFileSync(join(runDir, "env"), "utf8")
    .split("\n")
    .flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])),
);
if (!env.DATABASE_URL) throw new Error(`${runDir}/env has no DATABASE_URL`);
/** db.sh reads only, so the seeded rows go through a connection of the check's own. */
const database = createDatabase(env.DATABASE_URL, 1);
const repo = `acme/warm-${randomUUID().slice(0, 6)}`;
const recipeText = JSON.stringify({ setup: ["true"], checks: {} });
const parsed = parseRecipe(recipeText);
if (!parsed.ok) throw new Error(`the check's recipe must parse: ${parsed.error}`);
const hash = recipeHashOf(parsed.recipe);
const key = (c: string) => c.repeat(64);

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const sql = async (query: string) => void (await database.db.execute(raw.raw(query)));
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};

async function reloadUntil(page: Page, region: Locator, text: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto("/repos");
    if (await region.getByText(text).isVisible()) return;
    if (Date.now() > deadline) throw new Error(`${repo} never showed ${JSON.stringify(text)}; it reads ${JSON.stringify(await region.textContent())}`);
    await Bun.sleep(1_000);
  }
}

/** The local factory takes no snapshots, so each state is a row written the way buildWarmSnapshot writes it. */
const insert = (id: string, status: string, extra: string) =>
  sql(
    `insert into warm_snapshots (id, repo, warm_key, recipe_hash, provision_hash, main_sha, status, sandbox_group_id, ${extra.split("|")[0]}) values ('${id}', '${repo}', '${key(id.at(-1) ?? "0")}', '${hash}', '${"b".repeat(64)}', '${"c".repeat(40)}', '${status}', 'sbg-local000000000000000', ${extra.split("|")[1]})`,
  );

const served = await serveFakeGitHub({ [repo]: { installation: 7, files: { "README.md": "warm check\n", "bun.lock": "lock\n", [RECIPE_PATH]: recipeText } } });
const dashboard = await openDashboard("warm-snapshot");
const { page, note, capture } = dashboard;
try {
  await page.goto("/repos");
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  const row = page.getByRole("list", { name: "Registered repositories" }).getByRole("listitem", { name: repo });
  const warm = row.getByRole("region", { name: `Warm snapshot of ${repo}` });
  await reloadUntil(page, row, `Recipe ${hash.slice(0, 12)}.`);
  const files = await rows(`select coalesce(warm_files, '-') from repo_recipes where repo = '${repo}'`);
  check(/^[0-9a-f]{64}$/.test(files), `syncRepo recorded warm_files ${files}`);
  await warm.getByText("No warm snapshot yet. Jobs start from the base snapshot.").waitFor();
  check((await warm.getAttribute("data-warm-snapshot")) === "none", "the warm section is not in state none");
  await capture("01-none", `section[aria-label="Warm snapshot of ${repo}"]`);
  await capture("01-none-page", "main");
  note({ step: "recipe read, no warm snapshot", warmFiles: files });

  const ready = `warm_${randomUUID().slice(0, -1)}a`;
  await insert(ready, "ready", `snapshot_id, finished_at|'snp-warmready', now()`);
  await reloadUntil(page, warm, `Ready: key ${key("a").slice(0, 12)}`);
  await warm.getByText(`at main ${"c".repeat(7)}.`).waitFor();
  check((await warm.getAttribute("data-warm-snapshot")) === "ready", "the warm section is not ready");
  await capture("02-ready", `section[aria-label="Warm snapshot of ${repo}"]`);
  note({ step: "ready row shows its key, time and main sha" });

  const building = `warm_${randomUUID().slice(0, -1)}b`;
  await insert(building, "building", `lease_owner, heartbeat_at, started_at|'trn-check', now(), now() + interval '1 second'`);
  await reloadUntil(page, warm, "Building since");
  await warm.getByText(`Ready: key ${key("a").slice(0, 12)}`).waitFor();
  check((await warm.getAttribute("data-warm-snapshot")) === "building", "the warm section is not building");
  await capture("03-building", `section[aria-label="Warm snapshot of ${repo}"]`);
  note({ step: "a build in progress shows its start and the ready snapshot jobs still use" });

  const error = "setup needs the required secrets NPM_TOKEN, and a warm snapshot is built without secrets so that none is ever in an image. Jobs in this repo start from the base snapshot.";
  await sql(`update warm_snapshots set status = 'failed', error = '${error}', finished_at = now(), lease_owner = null where id = '${building}'`);
  await sql(`update warm_snapshots set status = 'gone', retired_at = now() where id = '${ready}'`);
  await reloadUntil(page, warm, "Last build failed");
  await warm.getByText("Jobs start from the base snapshot.").waitFor();
  await warm.getByText(error).waitFor();
  check((await warm.getAttribute("data-warm-snapshot")) === "failed", "the warm section is not failed");
  await capture("04-failed", `section[aria-label="Warm snapshot of ${repo}"]`);
  note({ step: "a failed build shows its error, and with no ready row jobs use the base" });

  const log = join(runDir, "logs/workflows.log");
  const refusals = async () => (await $`grep -c "a scratch workspace has no access" ${log}`.nothrow().quiet().text()).trim();
  const before = Number(await refusals());
  await page.getByRole("button", { name: `Rebuild warm snapshot of ${repo}` }).click();
  await page.getByRole("status").getByText(`Rebuilding ${repo}'s warm snapshot.`).waitFor();
  await capture("05-rebuild", "main");
  const deadline = Date.now() + 30_000;
  let after = before;
  while (Date.now() < deadline && after <= before) {
    after = Number(await refusals());
    if (after <= before) await Bun.sleep(1_000);
  }
  check(after > before, "the local buildWarmSnapshot run never answered the Rebuild");
  const refused = `${after - before} new refusal(s) after ${before}`;
  check((await rows(`select count(*) from warm_snapshots where repo = '${repo}'`)) === "2", "the local build wrote a row; it should refuse before claiming");
  note({ step: "Rebuild started buildWarmSnapshot, which refuses locally before writing a row", log: refused.slice(0, 300) });
  await page.goto("/repos");
  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  await row.getByText("Disabled").waitFor();
  note({ step: "disabled the repo so the New job form keeps one default for later checks" });
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
  await database.end();
}
