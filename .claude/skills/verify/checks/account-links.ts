import { $ } from "bun";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type Dashboard, openDashboard } from "../scripts/drive";
import { LINEAR_ORG, seedConnection, serveFakeIdentity, SLACK_TEAM } from "../scripts/fake-identity";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const RUN_DIR = realpathSync(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"));
const db = join(import.meta.dir, "../scripts/db.sh");
const signInScript = join(import.meta.dir, "../scripts/sign-in.ts");

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();

async function signIn(who: string, out: string, invite: string): Promise<{ ok: boolean; output: string }> {
  const env = join(RUN_DIR, "env");
  const result = await $`env -i HOME=${process.env.HOME ?? ""} PATH=${process.env.PATH ?? ""} sh -c ${'set -a; . "$0"; set +a; exec bun --no-env-file "$@"'} ${env} ${signInScript} ${[out, who, invite]}`.nothrow().quiet();
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

const linkedRow = (dashboard: Dashboard, provider: string) => dashboard.page.getByRole("list", { name: "Linked accounts" }).locator(`li[data-provider="${provider}"]`);
const notice = async (dashboard: Dashboard) => (await dashboard.page.getByRole("status").innerText()).trim();

const { fake, stop } = await serveFakeIdentity();
const owner = await openDashboard("account-links");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
const callbacks: string[] = [];
owner.page.on("request", (request) => {
  if (request.url().includes("/account/link/") && request.url().includes("/callback")) callbacks.push(request.url());
});
let member: Dashboard | undefined;
let visitor: Dashboard | undefined;
try {
  await owner.page.goto("/account");
  expect((await owner.page.getByRole("heading", { name: "Linked accounts" }).count()) === 0, "with nothing connected, /account shows no Linked accounts card");
  await owner.capture("01-owner-nothing-connected", "main");

  await seedConnection("slack", { oauth: true });
  await seedConnection("linear", { oauth: false });
  await owner.page.goto("/account");
  expect((await linkedRow(owner, "slack").innerText()).includes("Not linked"), "Slack is connected with an OAuth client, so the owner can link it");
  expect((await linkedRow(owner, "linear").innerText()).includes("Ask the owner to connect Linear."), "Linear has no OAuth client, so it says to ask the owner");
  expect((await linkedRow(owner, "linear").getByRole("button", { name: "Connect Linear" }).count()) === 0, "Linear offers no Connect button");
  await owner.capture("02-owner-connect-offered", "main");

  fake.signInAs("slack", { userId: "U0OCTO", workspaceId: SLACK_TEAM, name: "Octo Cat" });
  await linkedRow(owner, "slack").getByRole("button", { name: "Connect Slack" }).click();
  await owner.page.waitForURL(/\/account\?link=linked/);
  const authorize = fake.authorizations.at(-1);
  expect(authorize?.searchParams.get("team") === SLACK_TEAM && authorize.searchParams.get("scope") === "openid profile", "the start route sent the browser to Slack's OIDC authorize page for the connected team", {
    params: authorize ? [...authorize.searchParams.keys()] : [],
  });
  expect((await linkedRow(owner, "slack").innerText()).includes("Linked as Octo Cat"), "the owner's Slack account is linked");
  expect((await notice(owner)) === "Your Slack account is linked.", "the page says so", { notice: await notice(owner) });
  await owner.capture("03-owner-linked", "main");
  const ownerId = await rows("select id from users where github_login = 'octocat'");
  expect((await rows("select user_id || '|' || external_id || '|' || workspace_id from identity_links where provider = 'slack'")) === `${ownerId}|U0OCTO|${SLACK_TEAM}`, "identity_links binds U0OCTO to the owner's user");

  const callback = callbacks.at(-1) ?? "";
  await owner.page.goto(new URL(callback).pathname + new URL(callback).search);
  expect((await notice(owner)).startsWith("The Slack link expired"), "replaying the callback is refused as a bad state", { notice: await notice(owner) });
  await owner.capture("04-owner-replay-refused", "main");

  await linkedRow(owner, "slack").getByRole("button", { name: "Disconnect Slack" }).click();
  await linkedRow(owner, "slack").getByRole("button", { name: "Connect Slack" }).waitFor();
  expect((await rows("select count(*) from identity_links")) === "0", "Disconnect removes the link row");
  fake.signInAs("slack", { userId: "U0OCTO", workspaceId: "T0ELSEWHERE", name: "Octo Cat" });
  await linkedRow(owner, "slack").getByRole("button", { name: "Connect Slack" }).click();
  await owner.page.waitForURL(/\/account\?link=wrong_workspace/);
  expect((await notice(owner)).includes("another workspace"), "an account in another workspace is refused", { notice: await notice(owner) });
  expect((await rows("select count(*) from identity_links")) === "0", "and links nothing");
  await owner.capture("05-owner-wrong-workspace", "main");

  fake.signInAs("slack", { userId: "U0OCTO", workspaceId: SLACK_TEAM, name: "Octo Cat" });
  await linkedRow(owner, "slack").getByRole("button", { name: "Connect Slack" }).click();
  await owner.page.waitForURL(/\/account\?link=linked/);

  await owner.page.goto("/members");
  await owner.page.getByRole("textbox", { name: "GitHub login" }).fill("hubot");
  await owner.page.getByRole("button", { name: "Invite" }).click();
  const invite = await owner.page.getByTestId("invite-link").inputValue();
  const joined = await signIn("hubot", join(RUN_DIR, "hubot.json"), new URL(invite).pathname.split("/").at(-1) ?? "");
  expect(joined.ok, "hubot joins as a member", { output: joined.output });

  member = await openDashboard("account-links-hubot", { as: "hubot" });
  await member.page.goto("/account");
  await member.capture("06-member-connect-offered", "main");
  fake.signInAs("slack", { userId: "U0HUBOT", workspaceId: SLACK_TEAM, name: "Hubot" });
  await linkedRow(member, "slack").getByRole("button", { name: "Connect Slack" }).click();
  await member.page.waitForURL(/\/account\?link=linked/);
  expect((await linkedRow(member, "slack").innerText()).includes("Linked as Hubot"), "the member links their own Slack account");
  expect((await linkedRow(member, "linear").innerText()).includes("Ask the owner to connect Linear."), "the member is told to ask the owner about Linear");
  await member.capture("07-member-linked", "main");

  await seedConnection("linear", { oauth: true });
  fake.signInAs("linear", { userId: "lin-hubot", workspaceId: LINEAR_ORG, name: "Hubot" });
  await member.page.goto("/account");
  await linkedRow(member, "linear").getByRole("button", { name: "Connect Linear" }).click();
  await member.page.waitForURL(/\/account\?link=linked/);
  expect((await linkedRow(member, "linear").innerText()).includes("Linked as Hubot"), "the member links Linear once the owner adds its OAuth client");
  const liveLinear = [...fake.live.values()].filter((token) => token.provider === "linear").length;
  expect(fake.revoked.length === 1 && liveLinear === 0, "the Linear token was revoked after the viewer read", { revoked: fake.revoked.length, liveLinear });
  await member.capture("08-member-linked-linear", "main");

  const hubotId = await rows("select id from users where github_login = 'hubot'");
  expect(
    (await rows("select provider || '|' || external_id || '|' || user_id from identity_links order by provider, external_id")) === [`linear|lin-hubot|${hubotId}`, `slack|U0HUBOT|${hubotId}`, `slack|U0OCTO|${ownerId}`].join("\n"),
    "identity_links holds one row per person and provider",
  );
  const tokenRows = await rows("select count(*) from (select row_to_json(t)::text as r from identity_links t union all select row_to_json(t)::text from verifications t union all select row_to_json(t)::text from accounts t) x where r like '%-token-%'");
  expect(tokenRows === "0", "no provider token is stored in identity_links, verifications or accounts");
  expect((await rows("select count(*) from accounts where provider_id <> 'github'")) === "0", "linking added no Better Auth account");

  await owner.page.goto("/account/link/slack");
  expect(new URL(owner.page.url()).pathname === "/account", "a GET of the start path lands on /account and issues no state", { landed: owner.page.url() });

  await seedConnection("slack", { oauth: true, workspaceId: "T0MOVED" });
  await owner.page.goto("/account");
  expect((await linkedRow(owner, "slack").innerText()).includes("Linked to another workspace"), "after the owner connects another Slack team, the old link says so");
  expect((await linkedRow(owner, "slack").getByRole("button", { name: "Reconnect Slack" }).count()) === 1, "and offers Reconnect");
  await owner.capture("10-owner-other-workspace", "main");
  fake.signInAs("slack", { userId: "U0OCTO", workspaceId: "T0MOVED", name: "Octo Cat" });
  await linkedRow(owner, "slack").getByRole("button", { name: "Reconnect Slack" }).click();
  await owner.page.waitForURL(/\/account\?link=relinked/);
  expect((await linkedRow(owner, "slack").innerText()).includes("Linked as Octo Cat"), "Reconnect links the account in the new team");
  expect((await rows("select workspace_id from identity_links where provider = 'slack' and external_id = 'U0OCTO'")) === "T0MOVED", "the link now records the new team");

  visitor = await openDashboard("account-links-visitor", { as: "anonymous" });
  await visitor.page.goto("/account#linked-accounts");
  const landed = new URL(visitor.page.url());
  expect(landed.pathname === "/sign-in" && landed.searchParams.get("next") === "/account", "a signed-out visit to the Slack button's target signs in first and returns to /account", { landed: landed.pathname + landed.search });
  await visitor.page.goto(`/sign-in?next=${encodeURIComponent("/.//evil.test")}`);
  expect((await visitor.page.locator('input[name="next"]').count()) === 0, "sign-in drops a return path that normalizes to another site");
  await visitor.capture("09-signed-out-start");

  if (failures.length) throw new Error(failures.join("\n"));
  console.log(JSON.stringify({ ok: true, evidence: owner.evidence }));
} finally {
  await visitor?.close();
  await member?.close();
  await owner.close();
  await stop();
}
