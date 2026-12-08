import { $ } from "bun";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";
import { seedEnabledRepo, serveFakeLinear } from "../scripts/fake-linear";

const db = join(import.meta.dir, "../scripts/db.sh");
const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const REPO = "acme/linear-verify";
const API_KEY = "lin_api_verify";

const { fake, deliver, stop } = await serveFakeLinear(API_KEY);
const owner = await openDashboard("linear-setup");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
const page = owner.page;
const state = () => page.locator("[data-linear-state]").getAttribute("data-linear-state");
async function settle(until: string) {
  for (let i = 0; i < 30; i++) {
    await page.reload();
    if ((await state()) === until) return true;
    await page.waitForTimeout(1_000);
  }
  return false;
}
async function remainingCountsOnlyRequiredSteps() {
  const remaining = Number(await page.locator("[data-setup-remaining]").getAttribute("data-setup-remaining"));
  const required = await page.locator('li[data-state="todo"]:not([data-step="linear"])').count();
  return remaining === required;
}
async function save(fields: { apiKey?: string; defaultRepo?: string }) {
  if (fields.apiKey !== undefined) await page.getByLabel("API key").fill(fields.apiKey);
  if (fields.defaultRepo !== undefined) await page.getByLabel("Default repository").selectOption(fields.defaultRepo);
  await page.getByRole("button", { name: /^(Connect Linear|Save)$/ }).click();
  await page.getByRole("status").waitFor();
}

try {
  await seedEnabledRepo(REPO);
  await page.goto("/setup");
  expect(await remainingCountsOnlyRequiredSteps(), "the steps left count no optional step while Connect Linear is to do");
  const step = page.locator('[data-step="linear"]');
  expect((await step.getAttribute("data-state")) === "todo" && (await step.innerText()).includes("Optional"), "setup lists Connect Linear as an optional step to do");
  await owner.capture("01-setup-linear-optional", "main");

  await step.getByRole("link", { name: "Connect Linear" }).click();
  await page.waitForURL((url) => url.pathname === "/setup/linear");
  expect((await state()) === "none", "a fresh factory shows Linear as not connected");
  await owner.capture("02-linear-not-connected", "main");

  await save({ apiKey: "lin_api_wrong" });
  expect(await settle("failed"), "a key Linear refuses ends in failed");
  const failure = await page.locator("[data-linear-failure]").innerText();
  expect(failure.includes("Linear refused the API key"), "the page shows why", { failure });
  await owner.capture("03-linear-key-refused", "main");

  const down = { status: 503, body: {} };
  fake.scripted.set("Viewer", Array.from({ length: 60 }, () => down));
  await save({ apiKey: API_KEY, defaultRepo: REPO });
  for (let i = 0; i < 30 && !fake.calls.some((c) => c.operation === "Viewer"); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(3_000);
  await page.reload();
  expect((await state()) === "connecting", "an outage leaves the connection checking, not failed", { state: await state() });
  const checkAgain = page.getByRole("button", { name: "Check again" });
  expect(await checkAgain.isVisible(), "a connection still checking offers Check again");
  await owner.capture("03b-linear-checking", "main");
  fake.scripted.delete("Viewer");
  await checkAgain.click();
  await page.getByRole("status").waitFor();
  expect(await settle("connected"), "Check again connects once Linear answers");
  const organization = await page.locator("[data-linear-organization]").innerText();
  expect(organization.includes("Acme") && organization.includes("/api/linear/webhook"), "the page names the workspace and the webhook URL", { organization });
  const hooks = [...fake.webhooks.values()];
  expect(hooks.length === 1 && hooks[0]!.url === new URL("/api/linear/webhook", owner.base).toString(), "one webhook points at this dashboard", { hooks: hooks.map((h) => h.url) });
  expect(["factory", "factory-failed", "Repository"].every((name) => [...fake.labels.values()].some((l) => l.name === name)), "the labels exist in the workspace");
  expect((await rows("select config->>'defaultRepo' from source_connections where source = 'linear'")) === REPO, "the default repo is stored");
  const apiKeyStored = await rows(`select count(*) from source_connections where outbound like '%${API_KEY}%' or inbound like '%${API_KEY}%'`);
  expect(apiKeyStored === "0", "the API key is stored sealed, never as text");
  await owner.capture("04-linear-connected", "main");

  const alice = fake.addUser("Alice Member");
  const issue = fake.seedIssue({ title: "Verify the Linear webhook" });
  const delivered = await deliver(fake.issueDelivery(issue.id, "update", alice, fake.label(issue.id, "factory", alice).updatedFrom), "verify-delivery-1");
  expect(delivered.status === 200, "a signed delivery is accepted", { status: delivered.status });
  const forged = fake.sign(fake.issueDelivery(issue.id, "update", alice), "verify-forged", "not-the-secret");
  const refused = await fetch(new URL("/api/linear/webhook", owner.base), { method: "POST", headers: forged.headers, body: forged.body });
  expect(refused.status === 401, "a delivery signed with another secret is refused", { status: refused.status });
  await page.reload();
  const deliveries = await page.getByRole("list", { name: "Recent Linear deliveries" }).innerText();
  expect(deliveries.includes(`filing ${issue.id}`), "the delivery shows on the page with its verdict", { deliveries });
  await owner.capture("05-linear-delivery", "main");

  await page.goto("/setup");
  expect((await page.locator('[data-step="linear"]').getAttribute("data-state")) === "done", "the setup step is done once Linear is connected");
  expect(await remainingCountsOnlyRequiredSteps(), "the steps left still count only the required steps");
  await owner.capture("06-setup-linear-done", "main");

  if (failures.length) throw new Error(failures.join("\n"));
  console.log(JSON.stringify({ ok: true, evidence: owner.evidence }));
} finally {
  await owner.close();
  await stop();
}
