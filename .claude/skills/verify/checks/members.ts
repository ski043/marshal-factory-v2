import { $ } from "bun";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type Dashboard, openDashboard } from "../scripts/drive";

const TURN_BUDGET_MS = 600_000;
const REPO_ROOT = join(import.meta.dir, "../../../..");
const RUN_DIR = realpathSync(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"));
const db = join(import.meta.dir, "../scripts/db.sh");
const signInScript = join(import.meta.dir, "../scripts/sign-in.ts");
const task = `verify members ${new Date().toISOString()}`;
const OWNER_ONLY = ["/connect", "/setup/github-app", "/members", "/repos", "/settings"];

/** Runs sign-in.ts with only the run's env, as up.sh does, and returns where GitHub's callback sent the browser. */
async function signIn(who: string, out: string, invite?: string): Promise<{ ok: boolean; output: string }> {
  const env = join(RUN_DIR, "env");
  const args = invite === undefined ? [out, who] : [out, who, invite];
  const result = await $`env -i HOME=${process.env.HOME ?? ""} PATH=${process.env.PATH ?? ""} sh -c ${'set -a; . "$0"; set +a; exec bun --no-env-file "$@"'} ${env} ${signInScript} ${args}`.nothrow().quiet();
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();

async function inviteOnMembersPage(owner: Dashboard, login: string, step: string): Promise<string> {
  const { page, capture } = owner;
  await page.goto("/members");
  await page.getByRole("textbox", { name: "GitHub login" }).fill(login);
  await page.getByRole("button", { name: "Invite" }).click();
  const link = await page.getByTestId("invite-link").inputValue();
  await capture(step, "main");
  return link;
}

const tokenOf = (link: string) => new URL(link).pathname.split("/").at(-1) ?? "";

async function seatRow(owner: Dashboard, login: string) {
  await owner.page.goto("/members");
  return owner.page.getByRole("table", { name: "Members" }).locator(`tr[data-login="${login}"]`);
}

async function removeOnMembersPage(owner: Dashboard, login: string, button: "Remove" | "Revoke", step: string): Promise<void> {
  const row = await seatRow(owner, login);
  await row.getByRole("button", { name: button }).click();
  await owner.page.getByRole("alertdialog").getByRole("button", { name: button }).click();
  await owner.page.getByRole("table", { name: "Members" }).locator(`tr[data-login="${login}"][data-state="removed"]`).waitFor();
  await owner.capture(step, "main");
}

const owner = await openDashboard("members");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
let member: Dashboard | undefined;
let visitor: Dashboard | undefined;
try {
  const link = await inviteOnMembersPage(owner, "hubot", "01-owner-invited-hubot");
  expect(new URL(link).pathname.startsWith("/sign-in/invite/"), "the invite link points at the invite landing page", { link: new URL(link).pathname.replace(/[^/]+$/, "<token>") });
  expect((await (await seatRow(owner, "hubot")).getAttribute("data-state")) === "invited", "hubot's row is invited");
  expect(!(await owner.page.getByTestId("invite-link").isVisible()), "the link is not shown again after a reload");

  visitor = await openDashboard("members-visitor", { as: "anonymous" });
  await visitor.page.goto(new URL(link).pathname);
  expect((await visitor.page.getByTestId("invited-login").innerText()) === "hubot", "the landing page names the invited login");
  await visitor.capture("02-invite-landing");

  const hubotState = join(RUN_DIR, "hubot.json");
  const joined = await signIn("hubot", hubotState, tokenOf(link));
  expect(joined.ok, "hubot signs in through the link", { output: joined.output });
  expect((await rows("select state || '|' || github_id from members where login = 'hubot'")) === "active|480938", "hubot's seat is active and bound to the GitHub id");

  member = await openDashboard("members-hubot", { as: "hubot" });
  const { page } = member;
  await page.goto("/");
  const header = page.getByRole("banner");
  const ownerLinks = await Promise.all(["Connect", "GitHub App", "Members", "Settings"].map((name) => header.getByRole("link", { name }).count()));
  expect(ownerLinks.every((count) => count === 0), "hubot's header shows no owner links", { ownerLinks });
  expect((await header.innerText()).includes("hubot"), "the header names hubot");
  await page.getByRole("textbox", { name: "Task" }).fill(task);
  await member.capture("03-hubot-home", "body");
  await page.getByRole("button", { name: "Start job" }).click();
  await page.waitForURL(/\/jobs\/[^/]+$/);
  const job = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  member.note({ step: "hubot filed a job", job });
  const jobUrl = new URL(page.url()).pathname;

  const question = page
    .getByRole("region", { name: "Inbox items" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task }) })
    .getByRole("region", { name: "Question" });
  await page.goto("/inbox");
  await question.waitFor({ timeout: TURN_BUDGET_MS });
  await member.capture("04-hubot-inbox", "main");

  await question.getByRole("textbox", { name: "Your answer" }).fill("Continue as before.");
  await question.getByRole("button", { name: "Send answer" }).click();
  await page.goto(jobUrl);
  await page.getByRole("list", { name: "Timeline" }).getByText("Turn 2 started").waitFor({ timeout: 60_000 });
  await member.capture("05-hubot-answered", "main");

  await page.getByRole("list", { name: "Timeline" }).getByText(/Turn 2 ended/).waitFor({ timeout: TURN_BUDGET_MS });
  await page.getByRole("region", { name: "Driver" }).getByRole("button", { name: "Take over" }).click();
  await page.getByRole("region", { name: "Driver" }).getByText("Taken over by you.").waitFor();
  await member.capture("06-hubot-took-over", "main");
  const hubotActor = await rows("select 'user:' || user_id from accounts where provider_id = 'github' and account_id = '480938'");
  expect((await rows(`select coalesce(driver, '') from jobs where id = '${job}'`)) === hubotActor, "hubot drives the job before removal", { hubotActor });

  for (const path of OWNER_ONLY) {
    const response = await page.goto(path);
    member.note({ path, status: response?.status() });
    expect(response?.status() === 404, `${path} answers 404 to a member`, { status: response?.status() });
  }
  await member.capture("07-hubot-owner-page-404");

  await removeOnMembersPage(owner, "hubot", "Remove", "08-owner-removed-hubot");
  expect((await rows("select count(*) from sessions s join accounts a on a.user_id = s.user_id where a.account_id = '480938'")) === "0", "hubot has no session left");
  expect((await rows(`select coalesce(driver, '') from jobs where id = '${job}'`)) === "", "removal handed hubot's job back");
  const handBack = await rows(`select payload->>'how' || '|' || (payload->>'by') from events where job = '${job}' and type = 'driver.changed' order by seq desc limit 1`);
  const ownerActor = await rows("select 'user:' || a.user_id from owner_binding b join accounts a on a.provider_id = 'github' and a.account_id = b.github_id");
  expect(handBack === `force|${ownerActor}`, "the hand back is a force hand back by the owner", { handBack });

  await page.goto("/");
  const landed = new URL(page.url()).pathname;
  expect(landed === "/sign-in", "hubot's next request is signed out", { landed });
  await member.capture("09-hubot-after-removal");
  const again = await signIn("hubot", join(RUN_DIR, "hubot-again.json"));
  expect(!again.ok && again.output.includes("error=not_invited"), "a fresh sign-in by hubot is refused as not invited", { output: again.output });

  const relink = await (async () => {
    const row = await seatRow(owner, "hubot");
    await row.getByRole("button", { name: "New link" }).click();
    const value = await owner.page.getByTestId("invite-link").inputValue();
    await owner.capture("10-owner-new-link", "main");
    return value;
  })();
  await removeOnMembersPage(owner, "hubot", "Revoke", "11-owner-revoked");
  await visitor.page.goto(new URL(relink).pathname);
  expect((await visitor.page.getByRole("heading", { level: 1 }).innerText()) === "Invite link not valid", "a revoked link's landing page says it is not valid");
  await visitor.capture("12-revoked-landing");
  const revoked = await signIn("hubot", join(RUN_DIR, "hubot-revoked.json"), tokenOf(relink));
  expect(!revoked.ok && revoked.output.includes("error=invite_invalid"), "a sign-in through the revoked link is refused as invite_invalid", { output: revoked.output });
  await visitor.page.goto("/sign-in/error?error=invite_invalid");
  await visitor.capture("13-invite-invalid-error");

  await owner.page.goto("/activity");
  const activity = (await owner.page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  await owner.capture("14-activity", "main");
  for (const line of ["octocat invited hubot", "hubot joined the team", "octocat removed hubot", "octocat revoked the invite of hubot"]) {
    expect(activity.some((row) => row.startsWith(line)), `activity shows "${line}"`);
  }
  expect((await owner.page.getByRole("list", { name: "Activity" }).getByRole("link", { name: "hubot" }).count()) === 0, "member rows have no link");

  const rebuild = await $`${db} rebuild-check`.nothrow().quiet();
  await Bun.write(join(owner.evidence, "rebuild-check.txt"), `${rebuild.stdout}${rebuild.stderr}`);
  expect(rebuild.exitCode === 0, "db.sh rebuild-check is clean");
  await Bun.write(join(owner.evidence, "db-members.txt"), await $`${db} sql ${"select login, state, github_login, invited_at, joined_at, removed_at, version from members"}`.text());
  await Bun.write(join(owner.evidence, "db-member-events.txt"), await $`${db} sql ${"select seq, stream, stream_version, type, payload - 'token_hash' as payload from events where stream like 'member:%' order by seq"}`.text());

  if (failures.length) throw new Error(`failed:\n${failures.join("\n")}`);
  console.log(JSON.stringify({ ok: true, job, evidence: [owner.evidence, member.evidence, visitor.evidence] }));
} finally {
  await member?.close();
  await visitor?.close();
  await owner.close();
  if (existsSync(join(RUN_DIR, "hubot.json"))) await $`rm -f ${join(RUN_DIR, "hubot.json")} ${join(RUN_DIR, "hubot-again.json")} ${join(RUN_DIR, "hubot-revoked.json")}`.quiet();
}
