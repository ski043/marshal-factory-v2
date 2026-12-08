import { webhookRequest } from "@factory/testing";
import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";
import { serveFakeGitHub } from "../scripts/fake-github";

const db = join(import.meta.dir, "../scripts/db.sh");
const suffix = randomUUID().slice(0, 6);
const added = `acme/web-${suffix}`;
const privateRepo = `acme/api-${suffix}`;

const repoFacts = async (repo: string) => (await $`${db} rows ${`select type || '|' || (payload->>'by') || '|' || coalesce(payload->>'enabled', '') from events where stream = 'repo:${repo}' order by seq`}`.text()).trim();
const enabledInDb = async (repo: string) => (await $`${db} rows ${`select enabled from repos where full_name = '${repo}'`}`.text()).trim();
const check = (ok: boolean, message: string) => {
  if (!ok) throw new Error(message);
};

const served = await serveFakeGitHub({ [added]: { installation: 7 }, [privateRepo]: { installation: 7, private: true } });
const dashboard = await openDashboard("repositories");
const { page, note, capture } = dashboard;
try {
  await page.goto("/");
  await page.getByRole("link", { name: "Repositories" }).click();
  await page.waitForURL(/\/repos$/);
  await page.getByRole("heading", { level: 1, name: "Repositories" }).waitFor();
  const available = page.getByRole("list", { name: "Repositories available to add" });
  const registered = page.getByRole("list", { name: "Registered repositories" });
  await available.getByRole("listitem", { name: added }).waitFor();
  check(await available.getByRole("listitem", { name: privateRepo }).getByText("Private").isVisible(), `${privateRepo} is not marked Private`);
  await capture("01-reachable", "main");
  note({ step: "reachable listed", repos: await available.getByRole("listitem").count() });

  await page.getByRole("button", { name: `Add ${added}` }).click();
  await page.getByRole("status").getByText(`${added} added.`).waitFor();
  await registered.getByRole("listitem", { name: added }).getByText("Enabled").waitFor();
  check((await available.getByRole("listitem", { name: added }).count()) === 0, `${added} is still offered after it was added`);
  check((await enabledInDb(added)) === "t", `repos row for ${added} is not enabled after Add`);
  await capture("02-added", "main");
  note({ step: "added", row: await enabledInDb(added) });

  await page.goto("/");
  check((await page.locator("select#repo option", { hasText: added }).count()) === 1, `the New job form does not offer ${added}`);

  await page.goto("/repos");
  await page.getByRole("button", { name: `Disable ${added}` }).click();
  await page.getByRole("status").getByText(`${added} disabled.`).waitFor();
  await registered.getByRole("listitem", { name: added }).getByText("Disabled").waitFor();
  check((await enabledInDb(added)) === "f", `repos row for ${added} is still enabled after Disable`);
  await capture("03-disabled", "main");
  note({ step: "disabled", row: await enabledInDb(added) });

  await page.goto("/");
  check((await page.locator("select#repo option", { hasText: added }).count()) === 0, `the New job form still offers disabled ${added}`);

  await page.goto("/repos");
  await page.getByRole("button", { name: `Enable ${added}` }).click();
  await page.getByRole("status").getByText(`${added} enabled.`).waitFor();
  await registered.getByRole("listitem", { name: added }).getByText("Enabled").waitFor();
  check((await enabledInDb(added)) === "t", `repos row for ${added} is not enabled after Enable`);
  await capture("04-enabled", "main");
  note({ step: "enabled", row: await enabledInDb(added) });

  const owner = (await $`${db} rows ${"select 'user:' || id from users where github_login = 'octocat'"}`.text()).trim();
  const facts = await repoFacts(added);
  check(facts === [`repo.added|${owner}|`, `repo.enabled_changed|${owner}|false`, `repo.enabled_changed|${owner}|true`].join("\n"), `the repo stream of ${added} reads:\n${facts}`);
  note({ step: "add, disable and enable each appended one fact naming the owner", facts: facts.split("\n") });

  served.github.installations.delete(added);
  const delivery = randomUUID();
  const body = JSON.stringify({
    action: "removed",
    installation: { id: 7 },
    repository_selection: "selected",
    repositories_added: [],
    repositories_removed: [{ id: 1, name: added.split("/")[1], full_name: added, private: false }],
  });
  const request = webhookRequest(served.webhookSecret, "installation_repositories", body, { delivery, url: `${dashboard.base}/api/github/webhook` });
  const answer = await fetch(request);
  check(answer.status === 202, `the webhook answered ${answer.status}`);
  const verdict = (await $`${db} rows ${`select payload->>'verdict' from events where stream = 'delivery:github:${delivery}'`}`.text()).trim();
  note({ step: "webhook", status: answer.status, verdict });
  check(verdict === "lost access to 1 repo", `the delivery's verdict is ${JSON.stringify(verdict)}`);

  await page.goto("/repos");
  const lost = registered.getByRole("listitem", { name: added });
  await lost.getByText("Disabled").waitFor();
  await lost.getByText("GitHub App has no access").waitFor();
  check((await enabledInDb(added)) === "f", `repos row for ${added} is still enabled after the removal webhook`);
  await capture("05-access-removed", "main");
  note({ step: "access removed", row: await enabledInDb(added) });
  check((await repoFacts(added)) === facts, "the webhook's disable appended a fact to the repo stream, but no person caused it");

  await page.getByRole("button", { name: `Enable ${added}` }).click();
  await page.getByRole("status").getByText(`The GitHub App cannot reach ${added}`).waitFor();
  check((await enabledInDb(added)) === "f", `Enable turned on ${added} although the App no longer reaches it`);
  await capture("06-enable-refused", "main");
  note({ step: "enable refused while unreachable", row: await enabledInDb(added) });

  await page.goto("/activity");
  const activity = (await page.getByRole("list", { name: "Activity" }).innerText()).split("\n");
  for (const verb of ["added", "disabled", "enabled"]) check(activity.some((line) => line.startsWith(`octocat ${verb} ${added}`)), `/activity has no row "octocat ${verb} ${added}"`);
  check(activity.filter((line) => line.includes(added)).length === 3, `/activity shows ${activity.filter((line) => line.includes(added)).length} rows for ${added}, not 3`);
  await capture("07-activity", "main");
  note({ step: "activity names the owner for add, disable and enable, and nothing for the webhook's disable" });

  await Bun.write(join(dashboard.evidence, "db-repo-facts.txt"), await $`${db} sql ${`select stream_version, type, payload from events where stream = 'repo:${added}' order by seq`}`.text());
  await Bun.write(join(dashboard.evidence, "db-repos.txt"), await $`${db} sql "select full_name, enabled, autonomy from repos order by full_name"`.text());
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
  await served.stop();
}
