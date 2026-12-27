import { expect, test } from "bun:test";
import { missingPermissions, REQUIRED_APP_CONFIG } from "./config";
import { appManifest, installUrl, webhookIsPublic } from "./manifest";

test("the manifest asks for exactly the permissions the factory uses and subscribes its webhook to the eight events", () => {
  const manifest = appManifest("https://factory-web.onrender.com/some/path", "a1b2c3");

  expect(manifest).toEqual({
    name: "Marshal Factory a1b2c3",
    url: "https://factory-web.onrender.com",
    redirect_url: "https://factory-web.onrender.com/setup/github-app/callback",
    setup_url: "https://factory-web.onrender.com/setup/github-app",
    setup_on_update: true,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read", issues: "write" },
    default_events: ["check_run", "check_suite", "status", "pull_request", "pull_request_review", "push", "issues", "issue_comment"],
    hook_attributes: { url: "https://factory-web.onrender.com/api/github/webhook", active: true },
  });
});

test("the manifest's permissions and events equal REQUIRED_APP_CONFIG", () => {
  const manifest = appManifest("https://factory-web.onrender.com", "a1b2c3");
  expect({ permissions: manifest.default_permissions, events: manifest.default_events }).toEqual(REQUIRED_APP_CONFIG);
});

test("a loopback dashboard cannot host the GitHub App webhook", () => {
  expect(webhookIsPublic("https://factory-web.onrender.com")).toBe(true);
  expect(webhookIsPublic("http://localhost:3000")).toBe(false);
  expect(webhookIsPublic("http://127.0.0.1:3000")).toBe(false);
  expect(webhookIsPublic("http://[::1]:3000")).toBe(false);
  expect(webhookIsPublic("not a url")).toBe(false);
});

test("the install link goes to the App's own installation page", () => {
  expect(installUrl("marshal-factory-a1b2c3")).toBe("https://github.com/apps/marshal-factory-a1b2c3/installations/new");
});

test("the checklist names what an installation that predates statuses and Actions still lacks, and nothing once it approved", () => {
  expect(missingPermissions({ contents: "write", pull_requests: "write", metadata: "read", checks: "read" })).toEqual(["statuses", "actions", "issues"]);
  expect(missingPermissions({ contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read" }), "an installation from before issues").toEqual(["issues"]);
  expect(missingPermissions({ contents: "read", pull_requests: "write", metadata: "read", checks: "write", statuses: "read", actions: "read", issues: "read" }), "write covers read, read does not cover write").toEqual(["contents", "issues"]);
  expect(missingPermissions(REQUIRED_APP_CONFIG.permissions)).toEqual([]);
});
