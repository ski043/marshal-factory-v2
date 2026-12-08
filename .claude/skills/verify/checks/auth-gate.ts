import { openDashboard } from "../scripts/drive";

const PAGES = ["/", "/inbox", "/activity", "/connect", "/members", "/repos", "/jobs/dashboard:nope"];
const STREAMS = ["/api/board/stream", "/api/activity/stream", "/api/jobs/dashboard:nope/stream", "/api/jobs/dashboard:nope/lens/diff"];

const dashboard = await openDashboard("auth-gate", { as: "anonymous" });
const { page, note, capture } = dashboard;
const failures: string[] = [];
try {
  for (const path of PAGES) {
    await page.goto(path);
    const landedUrl = new URL(page.url());
    const landed = landedUrl.pathname;
    const next = landedUrl.searchParams.get("next");
    note({ kind: "page", path, landed, next });
    if (landed !== "/sign-in") failures.push(`${path} landed on ${landed}`);
    if (next !== (path === "/" ? null : path)) failures.push(`${path} would return to ${next} after sign-in`);
  }
  await capture("sign-in");
  for (const path of STREAMS) {
    const response = await page.request.get(path, { maxRedirects: 0 });
    note({ kind: "api", path, status: response.status() });
    if (response.status() !== 401) failures.push(`${path} answered ${response.status()}`);
  }
  const health = await page.request.get("/api/health");
  note({ kind: "public", path: "/api/health", status: health.status() });
  if (health.status() !== 200) failures.push(`/api/health answered ${health.status()}`);
  if (failures.length) throw new Error(failures.join("\n"));
  console.log(JSON.stringify({ ok: true, evidence: dashboard.evidence }));
} finally {
  await dashboard.close();
}
