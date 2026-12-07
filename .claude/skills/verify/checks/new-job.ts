import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 90_000;
const task = `verify new-job ${new Date().toISOString()}`;
const db = join(import.meta.dir, "../scripts/db.sh");

const dashboard = await openDashboard("new-job");
const { page, note, capture } = dashboard;
try {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await capture("01-form-filled", "main");
  const submittedAt = Date.now();
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  note({ step: "submit", job, msToJobPage: Date.now() - submittedAt });

  await page.getByRole("heading", { level: 1, name: task }).waitFor();
  await page.getByRole("list", { name: "Timeline" }).getByText("Turn 1 started").waitFor({ timeout: 30_000 });
  await capture("02-turn-started", "main");

  await page.reload();
  await page.getByRole("list", { name: "Timeline" }).getByText("Turn 1 started").waitFor();
  note({ step: "reload mid-turn", timelineRows: await page.getByRole("list", { name: "Timeline" }).getByRole("listitem").count() });

  await page.getByRole("list", { name: "Timeline" }).getByText(/Turn 1 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  const rows = await page.getByRole("list", { name: "Timeline" }).getByRole("listitem").count();
  await capture("03-turn-ended", "main");
  note({ step: "turn ended", timelineRows: rows });

  const events = (await $`${db} sql ${`select count(*) from events where job = '${job}'`}`.text()).match(/^\s*(\d+)\s*$/m)?.[1];
  const repeats = (await $`${db} cursors ${job}`.text()).trim();
  note({ step: "database", events: Number(events), repeatedStreamVersions: repeats === "" ? 0 : repeats.split("\n").length });
  await Bun.write(join(dashboard.evidence, "db-job.txt"), await $`${db} job ${job}`.text());
  if (repeats !== "") throw new Error(`stream versions repeat for ${job}:\n${repeats}`);

  await page.goto("/");
  const card = page.getByRole("region", { name: "Board" }).getByText(task);
  await card.waitFor();
  await capture("04-board", "main");
  note({ step: "board shows the job", ok: true });
  console.log(JSON.stringify({ ok: true, job, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
