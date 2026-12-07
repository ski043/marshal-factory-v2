import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const task = `verify takeover ${new Date().toISOString()}`;
const db = join(import.meta.dir, "../scripts/db.sh");
const rows = async (query: string) => (await $`${db} rows ${query}`.text()).split("\n").filter(Boolean);

const dashboard = await openDashboard("takeover");
const { page, note, capture } = dashboard;
const timeline = page.getByRole("list", { name: "Timeline" });
const driver = page.getByRole("region", { name: "Driver" });
const question = page
  .getByRole("region", { name: "Inbox items" })
  .getByRole("listitem")
  .filter({ has: page.getByRole("link", { name: task }) })
  .getByRole("region", { name: "Question" });
try {
  await page.goto("/");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const jobUrl = page.url();
  const job = decodeURIComponent(new URL(jobUrl).pathname.split("/").at(-1) ?? "");
  note({ step: "filed", job });

  await page.goto("/inbox");
  await question.waitFor({ timeout: TURN_BUDGET_MS });
  note({ step: "turn 1 ended in a question", question: await question.getByRole("paragraph").first().innerText() });
  await capture("01-inbox-question", "main");

  await page.goto(jobUrl);
  await driver.getByRole("button", { name: "Take over" }).click();
  await driver.getByText("Taken over by you.").waitFor();
  note({ step: "taken over", driver: (await rows(`select driver from jobs where id = '${job}'`))[0] });

  await page.getByRole("tab", { name: "Command" }).click();
  const panel = page.getByRole("tabpanel", { name: "Command" });
  await panel.getByRole("textbox").fill("git log --oneline -1 && echo verify-command-ran");
  await panel.getByRole("button", { name: "Run" }).click();
  await panel.getByRole("list", { name: "Commands of this attempt" }).getByText("Exit 0").waitFor({ timeout: 120_000 });
  await panel.getByText(/verify-command-ran/).last().waitFor();
  await capture("02-command", "main");
  const ended = await rows(`select payload->>'outcome' from events where job = '${job}' and type = 'command.ended'`);
  note({ step: "command ran", outcomes: ended });
  if (!ended.includes("ok")) throw new Error(`command.ended outcomes: ${ended.join(", ")}`);

  await driver.getByRole("button", { name: "Hand back" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Hand back" }).click();
  await driver.getByRole("button", { name: "Take over" }).waitFor();
  note({ step: "handed back" });

  await page.goto("/inbox");
  await question.getByRole("textbox", { name: "Your answer" }).fill("Continue as before.");
  await question.getByRole("button", { name: "Send answer" }).click();
  await page.goto(jobUrl);
  await timeline.getByText("Turn 2 started").waitFor({ timeout: 60_000 });
  await timeline.getByText(/Resumed session/).waitFor({ timeout: 60_000 });
  note({ step: "answer resumed the session in turn 2" });

  await page.getByRole("region", { name: "Controls" }).getByRole("button", { name: "Interrupt" }).click();
  await timeline.getByText(/Turn 2 ended: interrupted/).waitFor({ timeout: 120_000 });
  await capture("03-interrupted", "main");
  note({ step: "interrupt ended turn 2" });

  await page.getByRole("button", { name: "Stop job" }).click();
  await page.getByRole("alertdialog", { name: "Stop this job?" }).getByRole("button", { name: "Stop job" }).click();
  await page.getByRole("region", { name: "Retry job" }).waitFor({ timeout: 60_000 });
  const stage = (await rows(`select stage from jobs where id = '${job}'`))[0];
  note({ step: "stopped", stage });
  if (stage !== "failed") throw new Error(`stage after stop is ${stage}`);

  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n").filter((line) => line.startsWith("octocat "));
  note({ step: "activity", entries: activity });
  await capture("04-activity", "main");

  const repeats = (await $`${db} cursors ${job}`.text()).trim();
  if (repeats !== "") throw new Error(`stream versions repeat for ${job}:\n${repeats}`);
  await Bun.write(join(dashboard.evidence, "db-job.txt"), await $`${db} job ${job}`.text());
  console.log(JSON.stringify({ ok: true, job, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
