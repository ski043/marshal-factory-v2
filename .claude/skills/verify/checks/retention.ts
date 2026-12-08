import { retentionPolicy } from "@factory/core";
import { createDatabase, spendSummary } from "@factory/db";
import { $ } from "bun";
import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { retention } from "../../../../apps/workflows/src/ops/retention";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const DAY = 86_400_000;
const task = `verify retention ${new Date().toISOString()}`;
const db = join(import.meta.dir, "../scripts/db.sh");

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const runEnv = readFileSync(join(process.env.VERIFY_RUN_DIR ?? join(import.meta.dir, "../../../../.verify/current"), "env"), "utf8");
const databaseUrl = runEnv.match(/^DATABASE_URL=(.+)$/m)?.[1];
assert(databaseUrl, "the run's env names DATABASE_URL");
const database = createDatabase(databaseUrl, 2);
const runRetention = (at: Date) => retention({ db: database.db, policy: retentionPolicy({}), log: () => {} }, { at: at.toISOString() });

const dashboard = await openDashboard("retention");
const { page, note, capture } = dashboard;
try {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  const jobPage = page.url();
  await page.getByRole("list", { name: "Timeline" }).getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  await page.getByRole("button", { name: "Stop job" }).click();
  await page.getByRole("alertdialog", { name: "Stop this job?" }).getByRole("button", { name: "Stop job" }).click();
  for (let i = 0; i < 60 && (await $`${db} rows ${`select stage from jobs where id = '${job}'`}`.text()).trim() !== "failed"; i++) await Bun.sleep(1_000);
  note({ step: "stopped", job });

  const today = new Date().toISOString().slice(0, 10);
  const spendQuery = `/spend?period=custom&from=${today}&to=${today}`;
  const totalsText = async () => {
    await page.goto(spendQuery);
    return (await page.getByRole("region", { name: "Totals" }).innerText()).replace(/\s+/g, " ");
  };
  const fixedNow = new Date();
  const periods = [
    { from: new Date(fixedNow.getTime() - DAY), to: fixedNow },
    { from: new Date(fixedNow.getTime() - 5 * 60_000), to: new Date(fixedNow.getTime() + 60 * 60_000) },
  ];
  const summaries = () => Promise.all(periods.map((period) => spendSummary(database.db, period, fixedNow)));
  const spendBefore = await summaries();
  const pageBefore = await totalsText();
  await capture("01-spend-before", "main");
  note({ step: "spend before", pageBefore, totals: spendBefore.map((s) => s.total) });

  await database.db.execute(sql`update job_wakes set wake_at = null where job = ${job}`);
  const archivedRun = await runRetention(new Date(Date.now() + 8 * DAY));
  note({ step: "archive run", archivedRun });
  const archivedAt = (await $`${db} rows ${`select archived_at from jobs where id = '${job}'`}`.text()).trim();
  assert(archivedAt !== "", `the stopped job is archived: ${JSON.stringify(archivedRun)}`);

  await page.goto("/jobs?stage=archived");
  const archivedRow = page.getByRole("table", { name: "Jobs" }).locator(`tr[data-job="${job}"]`);
  await archivedRow.waitFor();
  const archivedText = (await archivedRow.innerText()).replace(/\s+/g, " ");
  await capture("02-jobs-archived", "main");
  note({ step: "archived group", archivedText });
  assert(archivedText.includes("failed") && archivedText.includes("archived"), `the archived group shows the job as failed and archived: ${archivedText}`);
  await page.goto("/jobs?stage=failed");
  assert((await page.locator(`tr[data-job="${job}"]`).count()) === 0, "the Failed group leaves the archived job out");

  const prunedRun = await runRetention(new Date(Date.now() + 100 * DAY));
  note({ step: "prune run", prunedRun });
  const left = (await $`${db} rows ${`select (select count(*) from events where job = '${job}') + (select count(*) from jobs where id = '${job}')`}`.text()).trim();
  assert(left === "0", `the job's events and row are gone: ${left}`);

  await page.goto("/jobs");
  assert((await page.locator(`tr[data-job="${job}"]`).count()) === 0, "the jobs list leaves the pruned job out");
  await page.goto(jobPage);
  await page.getByText(/Its timeline was deleted on/).waitFor();
  const summary = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  await capture("03-pruned-job", "main");
  note({ step: "pruned page", summary });
  assert(/Spend \$\d+\.\d+ · (~\$\d+\.\d+|<\$0\.01) compute/.test(summary), `the summary keeps the model spend and the compute estimate: ${summary}`);

  const spendAfter = await summaries();
  note({ step: "spend after", totals: spendAfter.map((s) => s.total) });
  assert(JSON.stringify(spendAfter) === JSON.stringify(spendBefore), "spendSummary at a fixed now is the same before and after the prune");
  const pageAfter = await totalsText();
  await capture("04-spend-after", "main");
  note({ step: "spend page after", pageAfter });
  const stable = (text: string) => text.replace(/Compute estimate \S+/, "");
  assert(stable(pageAfter) === stable(pageBefore), `the spend page shows the same turns, model spend and tokens: ${pageBefore} vs ${pageAfter}`);

  const rebuild = await $`${db} rebuild-check`.nothrow();
  note({ step: "rebuild-check", exitCode: rebuild.exitCode });
  assert(rebuild.exitCode === 0, `projections equal a replay:\n${rebuild.stdout}`);
  console.log(JSON.stringify({ ok: true, job, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await database.end();
}
