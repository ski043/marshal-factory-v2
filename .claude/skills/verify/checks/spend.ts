import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const task = `verify spend ${new Date().toISOString()}`;
const db = join(import.meta.dir, "../scripts/db.sh");
const SPEND = /\$\d+\.\d+|[\d.]+[kM]? tokens|not metered/;
const COMPUTE = /~\$(\d+\.\d+) compute/;

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

const dashboard = await openDashboard("spend");
const { page, note, capture } = dashboard;
try {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  const timeline = page.getByRole("list", { name: "Timeline" });
  await timeline.getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  await capture("01-turn-ended", "main");
  await page.locator("main header").first().screenshot({ path: join(dashboard.evidence, "01-job-header.png") });

  const ended = (await timeline.getByText(/Turn 1 ended/).locator("..").innerText()).replace(/\s+/g, " ");
  assert(SPEND.test(ended), `the turn's end row shows a cost, tokens or not metered: ${ended}`);
  const header = (await page.locator("main header").first().innerText()).replace(/\s+/g, " ");
  const pageCompute = COMPUTE.exec(header);
  assert(SPEND.test(header), `the job header shows the model spend: ${header}`);
  assert(pageCompute, `the job header shows the compute estimate: ${header}`);
  const estimateTitle = await page.locator("main header").first().getByText(COMPUTE).getAttribute("title");
  assert(estimateTitle?.startsWith("Estimate:"), `the compute is labeled as an estimate: ${estimateTitle}`);
  note({ step: "job page", endedRow: ended, header, estimateTitle });

  const [input, output, cacheRead, cacheWrite] = (await $`${db} rows ${`select input_tokens, output_tokens, cache_read_tokens, cache_write_tokens from turns where job = '${job}' and n = 1`}`.text()).trim().split("|");
  note({ step: "turn row", input, output, cacheRead, cacheWrite });
  assert(input !== undefined && input !== "", "the turn row keeps the tokens the driver reported");
  assert(ended.includes("tokens") || ended.includes("$"), `a turn with stored tokens is not shown as not metered: ${ended}`);

  await page.goto("/");
  const card = page.getByRole("link", { name: `Open ${task}` }).locator("..");
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  await capture("02-board", "main");
  await card.screenshot({ path: join(dashboard.evidence, "02-board-card.png") });
  const cardText = (await card.innerText()).replace(/\s+/g, " ");
  const boardCompute = COMPUTE.exec(cardText);
  assert(SPEND.test(cardText), `the board card shows the model spend: ${cardText}`);
  assert(boardCompute, `the board card shows the compute estimate: ${cardText}`);
  const drift = Math.abs(Number(boardCompute[1]) - Number(pageCompute[1]));
  note({ step: "board card", cardText, boardUsd: boardCompute[1], pageUsd: pageCompute[1], drift });
  assert(drift < 0.002, `the board and the job page agree on the compute estimate within the seconds between reads: ${boardCompute[1]} vs ${pageCompute[1]}`);

  const rebuild = await $`${db} rebuild-check`.nothrow();
  note({ step: "rebuild-check", exitCode: rebuild.exitCode });
  assert(rebuild.exitCode === 0, `projections equal a replay:\n${rebuild.stdout}`);
  await Bun.write(join(dashboard.evidence, "db-job.txt"), await $`${db} job ${job}`.text());
  console.log(JSON.stringify({ ok: true, job, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
