import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const task = `verify spend-page ${new Date().toISOString()}`;
const db = join(import.meta.dir, "../scripts/db.sh");

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const dashboard = await openDashboard("spend-page");
const { page, note, capture } = dashboard;
try {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  await page.getByRole("list", { name: "Timeline" }).getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });

  await page.getByRole("banner").getByRole("link", { name: "Spend" }).click();
  await page.waitForURL(/\/spend$/);
  const totals = page.getByRole("region", { name: "Totals" });
  await totals.waitFor();
  await capture("01-spend", "main");
  const totalsText = (await totals.innerText()).replace(/\s+/g, " ");
  const turns = Number(/Turns (\d+)/.exec(totalsText)?.[1]);
  const stored = Number((await $`${db} rows ${"select (select count(*) from turns where started_at is not null and ended_at >= now() - interval '30 days') + (select count(*) from pruned_turns where started_at is not null and ended_at >= now() - interval '30 days')"}`.text()).trim());
  note({ step: "totals", job, totalsText, turns, stored });
  assert(turns === stored && turns > 0, `the Turns total counts every turn that ran and ended in the last 30 days: ${turns} vs ${stored}`);
  assert(/Model spend \$\d+\.\d+/.test(totalsText), `the total shows the model spend: ${totalsText}`);
  assert(/Compute estimate (~\$\d+\.\d+|<\$0\.01)/.test(totalsText), `the total shows the compute estimate: ${totalsText}`);
  const estimateTitle = await totals.getByText("Compute estimate").locator("..").locator("..").getAttribute("title");
  assert(estimateTitle?.startsWith("Up to $"), `the compute total says how it is estimated: ${estimateTitle}`);

  for (const [table, name] of [
    ["By agent", "Claude Code"],
    ["By model", "Claude Code · Default"],
  ] as const) {
    const row = (await page.getByRole("table", { name: table }).getByRole("row", { name: new RegExp(`^${name}`) }).innerText()).replace(/\s+/g, " ");
    note({ step: table, row });
    assert(new RegExp(`${turns} 0$`).test(row), `${table} gives ${name} every turn, none not metered: ${row}`);
  }
  const repo = (await $`${db} rows ${`select repo from jobs where id = '${job}'`}`.text()).trim();
  const repoRow = (await page.getByRole("table", { name: "By repository" }).getByRole("row", { name: new RegExp(`^${repo}`) }).innerText()).replace(/\s+/g, " ");
  note({ step: "By repository", repoRow });
  assert(repoRow.startsWith(repo), `By repository names the job's repository: ${repoRow}`);

  await page.getByRole("combobox", { name: "Period" }).selectOption("custom");
  await page.getByLabel("From", { exact: true }).fill("2020-01-01");
  await page.getByLabel("To", { exact: true }).fill("2020-01-31");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/period=custom/);
  await page.getByText("Nothing ran in this period.").first().waitFor();
  await capture("02-empty-range", "main");
  const emptyTotals = (await page.getByRole("region", { name: "Totals" }).innerText()).replace(/\s+/g, " ");
  note({ step: "custom range before any job", url: page.url(), emptyTotals });
  assert(/Turns 0/.test(emptyTotals) && emptyTotals.includes("no price"), `a range before any job is empty, with no price rather than $0: ${emptyTotals}`);
  const range = await page.getByRole("main").locator("header p").innerText();
  note({ step: "custom range header", range });
  assert(range.includes("from 2020-01-01 00:00 to 2020-02-01 00:00 UTC"), `the header names the custom range in UTC days, whatever the browser's zone: ${range}`);

  await page.goto("/spend?period=month");
  await totals.waitFor();
  const monthTurns = Number(/Turns (\d+)/.exec((await totals.innerText()).replace(/\s+/g, " "))?.[1]);
  const monthStored = Number((await $`${db} rows ${"select (select count(*) from turns where started_at is not null and ended_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC') + (select count(*) from pruned_turns where started_at is not null and ended_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')"}`.text()).trim());
  note({ step: "this month", monthTurns, monthStored });
  assert(monthTurns === monthStored, `This month counts the turns since the first of the month: ${monthTurns} vs ${monthStored}`);

  const rebuild = await $`${db} rebuild-check`.nothrow();
  note({ step: "rebuild-check", exitCode: rebuild.exitCode });
  assert(rebuild.exitCode === 0, `projections equal a replay:\n${rebuild.stdout}`);
  console.log(JSON.stringify({ ok: true, job, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
