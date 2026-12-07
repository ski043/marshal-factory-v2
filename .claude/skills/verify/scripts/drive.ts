import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";

const REPO_ROOT = join(import.meta.dir, "../../../..");

function currentRun(): { dir: string; baseUrl: string } {
  const dir = process.env.VERIFY_RUN_DIR ?? join(REPO_ROOT, ".verify/current");
  const file = join(dir, "env");
  if (!existsSync(file)) throw new Error(`no run at ${dir}. Start one with .claude/skills/verify/scripts/up.sh`);
  const baseUrl = readFileSync(file, "utf8").match(/^VERIFY_BASE_URL=(.+)$/m)?.[1];
  if (!baseUrl) throw new Error(`${file} has no VERIFY_BASE_URL`);
  return { dir: realpathSync(dir), baseUrl };
}

export interface Dashboard {
  page: Page;
  context: BrowserContext;
  base: string;
  /** Where this invocation's artifacts go: `<run>/evidence/<check>/<HHMMSS>/`. */
  evidence: string;
  /** Saves `<step>.png` and `<step>.aria.txt` of the page (or of `scope`) and returns the ARIA snapshot. */
  capture: (step: string, scope?: string) => Promise<string>;
  /** Records one proof line in `<check>/proof.jsonl`. */
  note: (fact: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

/** Opens the dashboard signed in as the owner, signed out with `{ as: "anonymous" }`, or as anyone `sign-in.ts` saved to `<run>/<as>.json`. Console and failed requests go to the evidence folder. */
export async function openDashboard(check: string, { as = "owner" }: { as?: string } = {}): Promise<Dashboard> {
  const run = currentRun();
  const evidence = join(run.dir, "evidence", check, new Date().toTimeString().slice(0, 8).replaceAll(":", ""));
  mkdirSync(evidence, { recursive: true });
  const browser: Browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: run.baseUrl, ...(as === "anonymous" ? {} : { storageState: join(run.dir, `${as}.json`) }) });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  const log = join(evidence, "browser.log");
  page.on("console", (message) => appendFileSync(log, `${new Date().toISOString()} console.${message.type()} ${message.text()}\n`));
  page.on("pageerror", (error) => appendFileSync(log, `${new Date().toISOString()} pageerror ${error.message}\n`));
  page.on("requestfailed", (request) => appendFileSync(log, `${new Date().toISOString()} requestfailed ${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}\n`));
  page.on("response", (response) => {
    if (response.status() >= 400) appendFileSync(log, `${new Date().toISOString()} http ${response.status()} ${response.request().method()} ${response.url()}\n`);
  });

  return {
    page,
    context,
    base: run.baseUrl,
    evidence,
    async capture(step, scope = "body") {
      const aria = await page.locator(scope).first().ariaSnapshot();
      await Bun.write(join(evidence, `${step}.aria.txt`), `${page.url()}\n${aria}\n`);
      await page.screenshot({ path: join(evidence, `${step}.png`), fullPage: true });
      return aria;
    },
    note(fact) {
      appendFileSync(join(evidence, "proof.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...fact })}\n`);
    },
    async close() {
      await context.tracing.stop({ path: join(evidence, "trace.zip") });
      await browser.close();
    },
  };
}

if (import.meta.main) {
  const [path = "/", check = "snapshot"] = process.argv.slice(2);
  const dashboard = await openDashboard(check);
  try {
    await dashboard.page.goto(path);
    await dashboard.page.waitForLoadState("networkidle").catch(() => {});
    console.log(await dashboard.capture(path.replace(/[^a-z0-9]+/gi, "_") || "root"));
    console.error(`evidence in ${dashboard.evidence}`);
  } finally {
    await dashboard.close();
  }
}
