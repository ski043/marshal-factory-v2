import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDashboard } from "../scripts/drive";

const SCRIPTS = join(import.meta.dir, "../scripts");
const NAME = `verify ${new Date().toISOString()}`;

const dashboard = await openDashboard("passkey");
const { page, context, note, capture, evidence } = dashboard;
const runDir = join(evidence, "../../..");
const runEnv = Object.fromEntries(
  readFileSync(join(runDir, "env"), "utf8")
    .split("\n")
    .flatMap((line) => (line.includes("=") ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]] : [])),
);

const sql = (query: string) => {
  const run = Bun.spawnSync([join(SCRIPTS, "db.sh"), "rows", query], { env: { ...process.env, VERIFY_RUN_DIR: runDir } });
  if (run.exitCode !== 0) throw new Error(`db.sh failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
};
const passkeysOfOctocat = () => sql("select count(*) from passkeys p join users u on u.id = p.user_id where u.github_login = 'octocat'");

function assert(ok: unknown, fact: string, detail: Record<string, unknown> = {}): void {
  note({ fact, ok: Boolean(ok), ...detail });
  if (!ok) throw new Error(`${fact} ${JSON.stringify(detail)}`);
}

const signOut = async () => {
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/sign-in");
};

try {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  note({ step: "virtual authenticator", authenticatorId, rpId: new URL(dashboard.base).hostname });

  await page.goto("/");
  await page.getByRole("link", { name: "Account" }).click();
  await page.waitForURL((url) => url.pathname === "/account");
  await capture("account-empty", "main");
  assert((await page.getByText("No passkeys yet.").count()) === 1, "the account page starts with no passkeys");

  await page.getByRole("textbox", { name: "Passkey name (optional)" }).fill(NAME);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await page.getByRole("list", { name: "Passkeys" }).getByText(NAME).waitFor();
  await capture("account-added", "main");
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  assert(credentials.length === 1 && credentials[0]?.isResidentCredential, "the authenticator holds one discoverable credential", { rpId: credentials[0]?.rpId });
  assert(passkeysOfOctocat() === "1", "the passkeys table holds one passkey for octocat");

  await signOut();
  await capture("signed-out");
  const sessionsBefore = sql("select count(*) from sessions");

  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await page.getByRole("link", { name: "Account" }).waitFor();
  await capture("signed-in-with-passkey");
  assert((await page.getByRole("link", { name: "Account" }).innerText()).trim() === "octocat", "the header names octocat after the passkey sign-in");
  assert(Number(sql("select count(*) from sessions")) === Number(sessionsBefore) + 1, "the passkey sign-in created one session", { sessionsBefore });

  await page.goto("/account");
  await page.getByRole("button", { name: `Remove ${NAME}` }).click();
  await page.getByText("No passkeys yet.").waitFor();
  await capture("account-removed", "main");
  assert(passkeysOfOctocat() === "0", "removing the passkey deletes its row");

  await signOut();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  const refusal = page.locator("main").getByRole("alert");
  await refusal.waitFor();
  await capture("removed-passkey-refused");
  assert((await refusal.innerText()).includes("does not know that passkey"), "a removed passkey no longer signs in", { message: await refusal.innerText() });
  assert(new URL(page.url()).pathname === "/sign-in", "the refused passkey stays on /sign-in");

  console.log(JSON.stringify({ ok: true, evidence }));
} finally {
  await dashboard.close();
  const restore = Bun.spawnSync(["bun", join(SCRIPTS, "sign-in.ts"), join(runDir, "owner.json")], { env: { ...process.env, ...runEnv } });
  if (restore.exitCode !== 0) console.error(`could not sign the owner back in: ${restore.stderr.toString()}`);
}
