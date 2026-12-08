import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const stamp = new Date().toISOString();
const first = `verify jobs-list first ${stamp}`;
const second = `verify jobs-list second ${stamp}`;
const db = join(import.meta.dir, "../scripts/db.sh");

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const dashboard = await openDashboard("jobs-list");
const { page, note, capture } = dashboard;
try {
  const file = async (task: string) => {
    await page.goto("/");
    await page.getByRole("textbox", { name: "Task" }).fill(task);
    await page.getByRole("button", { name: "Start job" }).click();
    await page.waitForURL(/\/jobs\/[^/]+$/);
    return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  };
  const firstJob = await file(first);
  await page.getByRole("list", { name: "Timeline" }).getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  const secondJob = await file(second);
  note({ step: "filed", firstJob, secondJob });

  await page.getByRole("banner").getByRole("link", { name: "Jobs" }).click();
  await page.waitForURL(/\/jobs$/);
  const table = page.getByRole("table", { name: "Jobs" });
  await table.waitFor();
  await capture("01-jobs", "main");
  const titles = await table.getByRole("row").locator("td:first-child").allInnerTexts();
  assert(titles.indexOf(second) === 0 && titles.indexOf(first) === 1, `the newest claim is first: ${titles.join(" | ")}`);
  const firstRow = (await table.locator(`tr[data-job="${firstJob}"]`).innerText()).replace(/\s+/g, " ");
  note({ step: "list", titles, firstRow });
  const repo = (await $`${db} rows ${`select repo from jobs where id = '${firstJob}'`}`.text()).trim();
  assert(repo !== "" && firstRow.includes(repo), `the row names the repository ${repo}: ${firstRow}`);
  assert(firstRow.includes("Claude Code · Default"), `the row names the agent and model: ${firstRow}`);
  assert(/\$\d+\.\d+/.test(firstRow) && /(~\$\d+\.\d+|<\$0\.01)/.test(firstRow), `the row shows the model spend and the compute estimate: ${firstRow}`);

  await page.getByRole("combobox", { name: "Stage" }).selectOption("waiting");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/stage=waiting/);
  await capture("02-waiting", "main");
  const waiting = await page.getByRole("table", { name: "Jobs" }).getByRole("row").locator("td:first-child").allInnerTexts();
  note({ step: "stage filter", url: page.url(), waiting });
  assert(waiting.includes(first), `the job that ended turn 1 at waiting is in Waiting: ${waiting.join(" | ")}`);

  await page.getByRole("combobox", { name: "Source" }).selectOption("github");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/source=github/);
  await page.getByText("No jobs match").waitFor();
  await capture("03-no-match", "main");
  note({ step: "source filter", url: page.url() });

  await page.goto("/jobs?period=custom&from=2020-01-01&to=2020-01-31");
  await page.getByText("No jobs match").waitFor();
  note({ step: "period filter before any job", url: page.url() });

  await page.goto("/jobs?stage=bogus&after=garbage");
  await page.getByRole("table", { name: "Jobs" }).waitFor();
  note({ step: "unreadable parameters read as unset" });

  await page.getByRole("link", { name: first }).click();
  await page.waitForURL((url) => decodeURIComponent(url.pathname) === `/jobs/${firstJob}`);
  note({ step: "row opens the job page", url: page.url() });

  const [stored, claimed] = (await $`${db} rows ${`select (extract(epoch from j.claimed_at) * 1000000)::bigint, (extract(epoch from date_trunc('milliseconds', e.created_at)) * 1000000)::bigint from jobs j join events e on e.stream = 'job:' || j.id and e.type = 'job.claimed' where j.id = '${firstJob}'`}`.text()).trim().split("|");
  note({ step: "claimed_at", stored, claimed });
  assert(stored !== undefined && stored === claimed, `jobs.claimed_at is the job.claimed time: ${stored} vs ${claimed}`);

  const rebuild = await $`${db} rebuild-check`.nothrow();
  note({ step: "rebuild-check", exitCode: rebuild.exitCode });
  assert(rebuild.exitCode === 0, `projections equal a replay:\n${rebuild.stdout}`);
  console.log(JSON.stringify({ ok: true, firstJob, secondJob, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
