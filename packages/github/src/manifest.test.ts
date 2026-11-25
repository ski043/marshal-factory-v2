import { expect, test } from "bun:test";
import { appManifest, installUrl } from "./manifest";

test("the manifest asks for exactly the permissions the factory uses, subscribes to nothing and has no webhook", () => {
  const manifest = appManifest("https://factory-web.onrender.com/some/path", "a1b2c3");

  expect(manifest).toEqual({
    name: "Marshal Factory a1b2c3",
    url: "https://factory-web.onrender.com",
    redirect_url: "https://factory-web.onrender.com/setup/github-app/callback",
    setup_url: "https://factory-web.onrender.com/setup/github-app",
    setup_on_update: true,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read" },
    default_events: [],
  });
  expect(manifest).not.toHaveProperty("hook_attributes");
});

test("the install link goes to the App's own installation page", () => {
  expect(installUrl("marshal-factory-a1b2c3")).toBe("https://github.com/apps/marshal-factory-a1b2c3/installations/new");
});
