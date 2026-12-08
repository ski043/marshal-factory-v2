import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type Dashboard, openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const RUN_DIR = realpathSync(process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current"));
const db = join(import.meta.dir, "../scripts/db.sh");
const signInScript = join(import.meta.dir, "../scripts/sign-in.ts");
const HUBOT_STATE = join(RUN_DIR, "hubot.json");
const repo = `acme/policy-${randomUUID().slice(0, 6)}`;
const POLICY_FORM = `form[aria-label="Policy of ${repo}"]`;

const rows = async (query: string) => (await $`${db} rows ${query}`.text()).trim();
const policyRow = () => rows(`select autonomy || '|' || coalesce(max_running::text, '-') || '|' || coalesce(default_harness, '-') || '|' || coalesce(default_model, '-') || '|' || require_bugbot::text from repos where full_name = '${repo}'`);
const policyFacts = async () => Number(await rows(`select count(*) from events where stream = 'repo:${repo}' and type = 'repo.policy_changed'`));

async function signIn(who: string, out: string, invite: string): Promise<{ ok: boolean; output: string }> {
  const env = join(RUN_DIR, "env");
  const result = await $`env -i HOME=${process.env.HOME ?? ""} PATH=${process.env.PATH ?? ""} sh -c ${'set -a; . "$0"; set +a; exec bun --no-env-file "$@"'} ${env} ${signInScript} ${out} ${who} ${invite}`.nothrow().quiet();
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

type ActionPost = { action: string; contentType: string; body: string };

/** Starts from a fresh /repos, so no earlier save's message is read as this one's. Returns the status and the action post the page sent. */
async function save(owner: Dashboard, values: { autonomy?: string; maxRunning?: string; harness?: string; model?: string; bugbot?: boolean }): Promise<{ outcome: string; post: ActionPost | null }> {
  const { page } = owner;
  await page.goto("/repos");
  const form = page.locator(POLICY_FORM);
  if (values.autonomy !== undefined) await form.getByRole("combobox", { name: "Autonomy" }).selectOption(values.autonomy);
  if (values.maxRunning !== undefined) await form.getByRole("spinbutton", { name: "Max running jobs" }).fill(values.maxRunning);
  if (values.harness !== undefined) await form.getByRole("combobox", { name: "Default harness" }).selectOption(values.harness);
  if (values.model !== undefined) await form.getByRole("combobox", { name: "Default model" }).selectOption(values.model);
  if (values.bugbot !== undefined) await form.getByRole("checkbox", { name: "Require Bugbot review" }).setChecked(values.bugbot);
  let post: ActionPost | null = null;
  const listen = (request: { method(): string; headers(): Record<string, string>; postData(): string | null }) => {
    const action = request.headers()["next-action"];
    if (request.method() === "POST" && action) post = { action, contentType: request.headers()["content-type"] ?? "", body: request.postData() ?? "" };
  };
  page.on("request", listen);
  await form.getByRole("button", { name: `Save policy of ${repo}` }).click();
  const outcome = form.locator("[role=status]:not(svg), [role=alert]");
  await outcome.waitFor();
  page.off("request", listen);
  return { outcome: await outcome.innerText(), post };
}

/** Sends the page's own action post again from `who`'s browser context, with a new request id and another autonomy. */
const replay = (who: Dashboard, post: ActionPost, autonomy: string) =>
  who.page.request.post(new URL("/repos", who.base).toString(), {
    headers: { "next-action": post.action, "content-type": post.contentType, accept: "text/x-component" },
    data: post.body.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, randomUUID()).replace(/"trial"|\btrial\b/, autonomy),
  });

const served = await serveFakeGitHub({ [repo]: { installation: 7 } });
const owner = await openDashboard("repo-policy");
const failures: string[] = [];
const expect = (ok: boolean, what: string, fact: Record<string, unknown> = {}) => {
  owner.note({ check: what, ok, ...fact });
  if (!ok) failures.push(what);
};
let member: Dashboard | undefined;
try {
  const { page } = owner;
  await page.goto("/repos");
  await page.getByRole("button", { name: `Add ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} added.`).waitFor();
  expect((await policyRow()) === "auto|-|-|-|false", "a new repo starts at auto with no cap, the workspace's harness and no Bugbot requirement", { row: await policyRow() });
  await owner.capture("01-policy-defaults", POLICY_FORM);

  const saved = await save(owner, { autonomy: "trial", maxRunning: "1", harness: "codex", model: "gpt-6.2-sol" });
  expect(saved.outcome === "Saved.", "saving autonomy, cap and default harness says Saved.", { outcome: saved.outcome });
  await owner.capture("02-policy-saved", POLICY_FORM);
  expect((await policyRow()) === "trial|1|codex|gpt-6.2-sol|false", "the row holds the new policy", { row: await policyRow() });
  expect((await policyFacts()) === 1, "the save appended one repo.policy_changed");
  const fact = await rows(`select payload->'changes' from events where stream = 'repo:${repo}' and type = 'repo.policy_changed' order by seq desc limit 1`);
  expect(
    Bun.deepEquals(JSON.parse(fact), { autonomy: { from: "auto", to: "trial" }, max_running: { from: null, to: 1 }, default_harness: { from: null, to: "codex" }, default_model: { from: null, to: "gpt-6.2-sol" } }),
    "repo.policy_changed names the changed fields as from and to",
    { fact },
  );
  const form = page.locator(POLICY_FORM);
  const shown = [await form.getByRole("combobox", { name: "Autonomy" }).inputValue(), await form.getByRole("combobox", { name: "Default model" }).inputValue()];
  expect(Bun.deepEquals(shown, ["trial", "gpt-6.2-sol"]), "after the save the form shows the saved policy", { shown });

  const unchanged = await save(owner, {});
  expect(unchanged.outcome === "Nothing changed.", "a save with nothing changed says so", { outcome: unchanged.outcome });
  expect((await policyFacts()) === 1, "a save with nothing changed appends nothing");

  const bugbot = await save(owner, { bugbot: true });
  expect(bugbot.outcome === "Saved.", "turning on Require Bugbot review says Saved.", { outcome: bugbot.outcome });
  await owner.capture("02b-bugbot-saved", POLICY_FORM);
  expect((await policyRow()) === "trial|1|codex|gpt-6.2-sol|true", "the row requires Bugbot", { row: await policyRow() });
  const bugbotFact = await rows(`select payload->'changes' from events where stream = 'repo:${repo}' and type = 'repo.policy_changed' order by seq desc limit 1`);
  expect(Bun.deepEquals(JSON.parse(bugbotFact), { require_bugbot: { from: false, to: true } }), "repo.policy_changed names only require_bugbot", { fact: bugbotFact });
  expect(await form.getByRole("checkbox", { name: "Require Bugbot review" }).isChecked(), "after the save the toggle shows the saved requirement");
  const bugbotHelp = await form.getByText(/If Bugbot never reviews a pull request/).innerText();
  expect(bugbotHelp.includes("hands it to you 10 minutes after its latest commit"), "the toggle's help says a pull request Bugbot never reviews is handed over after 10 minutes", { bugbotHelp });

  const presetFor = async () => {
    await page.goto("/");
    await page.getByRole("combobox", { name: "Repository" }).selectOption(repo);
    return [await page.getByRole("combobox", { name: "Harness" }).inputValue(), await page.getByRole("combobox", { name: "Model" }).inputValue()];
  };
  const unconnected = await presetFor();
  expect(Bun.deepEquals(unconnected, ["claude", ""]), "a repo default that is not connected (Codex here) makes the New job form start on a connected harness", { preset: unconnected });
  await owner.capture("03a-new-job-unconnected-default", "main");
  await save(owner, { harness: "claude", model: "claude-sonnet-5-5" });
  const preset = await presetFor();
  expect(Bun.deepEquals(preset, ["claude", "claude-sonnet-5-5"]), "the New job form switches to the repo's default harness and model", { preset });
  await owner.capture("03-new-job-repo-preset", "main");

  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  expect(activity.some((line) => line.startsWith(`octocat changed the policy of ${repo}`)), "activity shows octocat changed the policy of the repo");
  expect(
    activity.some((line) => line.includes("Autonomy: Auto → Trial; Max running jobs: No repo cap → 1; Default harness: Workspace default → Codex; Default model: Harness default → GPT-6.2 Sol")),
    "the activity row says what changed",
  );
  expect(activity.some((line) => line.includes("Require Bugbot review: Off → On")), "the activity row says the Bugbot requirement turned on");
  await owner.capture("04-activity", "main");

  if (!saved.post) throw new Error("the save sent no server action post to replay");
  const ownerReplay = await replay(owner, saved.post, "off");
  expect((await policyRow()).startsWith("off|"), "the replayed action post works for the owner", { status: ownerReplay.status(), row: await policyRow() });
  const factsBeforeMember = await policyFacts();

  await page.goto("/members");
  await page.getByRole("textbox", { name: "GitHub login" }).fill("hubot");
  await page.getByRole("button", { name: "Invite" }).click();
  const link = await page.getByTestId("invite-link").inputValue();
  const joined = await signIn("hubot", HUBOT_STATE, new URL(link).pathname.split("/").at(-1) ?? "");
  expect(joined.ok, "hubot joins as a member through an invite", { output: joined.output });

  member = await openDashboard("repo-policy-hubot", { as: "hubot" });
  const response = await member.page.goto("/repos");
  expect(response?.status() === 404, "/repos answers 404 to a member", { status: response?.status() });
  await member.capture("05-member-repos-404");
  const refused = await replay(member, saved.post, "auto");
  member.note({ replay: "member", status: refused.status() });
  expect((await policyRow()).startsWith("off|"), "the action refuses the member and leaves the row as it was", { status: refused.status(), row: await policyRow() });
  expect((await policyFacts()) === factsBeforeMember, "the member's post appends nothing");

  const reset = await save(owner, { autonomy: "auto", maxRunning: "", harness: "", bugbot: false });
  expect(reset.outcome === "Saved." && (await policyRow()) === "auto|-|-|-|false", "the check puts the defaults back", { row: await policyRow() });
  await page.getByRole("button", { name: `Disable ${repo}` }).click();
  await page.getByRole("status").getByText(`${repo} disabled.`).waitFor();

  await page.goto("/members");
  const seat = page.getByRole("table", { name: "Members" }).locator('tr[data-login="hubot"]');
  await seat.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await page.getByRole("table", { name: "Members" }).locator('tr[data-login="hubot"][data-state="removed"]').waitFor();

  const rebuild = await $`${db} rebuild-check`.nothrow().quiet();
  await Bun.write(join(owner.evidence, "rebuild-check.txt"), `${rebuild.stdout}${rebuild.stderr}`);
  expect(rebuild.exitCode === 0, "db.sh rebuild-check is clean");
  await Bun.write(join(owner.evidence, "db-repo.txt"), await $`${db} sql ${`select * from repos where full_name = '${repo}'`}`.text());
  await Bun.write(join(owner.evidence, "db-repo-events.txt"), await $`${db} sql ${`select seq, stream, stream_version, type, idempotency_key, payload from events where stream = 'repo:${repo}' order by seq`}`.text());

  if (failures.length) throw new Error(`failed:\n${failures.join("\n")}`);
  console.log(JSON.stringify({ ok: true, evidence: [owner.evidence, member.evidence] }));
} finally {
  await member?.close();
  await owner.close();
  await served.stop();
  await $`rm -f ${HUBOT_STATE}`.quiet();
}
