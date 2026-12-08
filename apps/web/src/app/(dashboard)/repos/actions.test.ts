import type { TaskName, TaskStarter } from "@factory/core";
import { createDatabase, type Database, listRepos, schema } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type GitHubApp, gitHubApp } from "@factory/github";
import { describeDb, FakeGitHub, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { redirect } from "next/navigation";
import * as services from "../../../services";

let signedIn: { id: string } | null = null;
let database: Database | undefined;
let github: FakeGitHub;
let app: GitHubApp | null = null;
let starts: { task: TaskName; args: unknown[]; key: string }[] = [];
let startRefusal: Error | null = null;
const starter: TaskStarter = {
  async start(task, args, key) {
    if (startRefusal) throw startRefusal;
    starts.push({ task, args, key });
    return { runId: `trn-${starts.length}` };
  },
  status: async () => "running",
  cancel: async () => "over",
};

mock.module("../../../principal", () => ({
  requireCan: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  tasks: async () => starter,
}));
mock.module("../../../github/app", () => ({ storedApp: async () => app }));

const { addRepository, refreshRecipe, setRepositoryEnabled } = await import("./actions");

const REQUEST = "5f0c7f8e-2b1d-4c3a-9e8f-1a2b3c4d5e6f";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  data.set("requestId", REQUEST);
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

const redirectOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = (await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as { digest?: string } | null;
  expect(error?.digest).toStartWith("NEXT_REDIRECT");
  return error!.digest!.split(";")[2]!;
};

const registered = async () => (await listRepos(database!.db)).map((row): [string, boolean] => [row.fullName, row.enabled]);

describeDb("the Repositories page's actions", () => {
  let pg: TestDatabase;

  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  beforeEach(async () => {
    signedIn = { id: "owner" };
    github = new FakeGitHub();
    github.seedRepo("acme/web", { "README.md": "web\n" }, 7);
    github.seedRepo("Acme/API", { "README.md": "api\n" }, 7);
    app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch });
    starts = [];
    startRefusal = null;
    await database!.db.delete(schema.repos);
  });
  afterAll(async () => {
    await database?.end();
    await pg?.drop();
  });

  test("a signed-out caller is sent to sign in and nothing is written", async () => {
    signedIn = null;
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/sign-in");
    expect(await registered()).toEqual([]);
  });

  test("Add registers a repo the App reaches, enabled, and starts the read of its recipe under the form's request", async () => {
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=added&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
    expect(starts).toEqual([{ task: "syncRepo", args: [{ repo: "acme/web" }], key: `syncRepo:acme/web:request:${REQUEST}` }]);
  });

  test("Add still registers the repo when the recipe read does not start", async () => {
    startRefusal = new Error("Render 503");
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=added&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
  });

  test("Refresh recipe starts a read for a registered repo only, and says when it did not start", async () => {
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/repos?result=not_registered&repo=acme%2Fweb");
    expect(starts).toEqual([]);
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    starts = [];
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web", requestId: "0e0d5b8a-3c2f-4e1d-8a7b-6c5d4e3f2a1b" })))).toBe("/repos?result=recipe_reading&repo=acme%2Fweb");
    expect(starts.map((s) => s.key)).toEqual(["syncRepo:acme/web:request:0e0d5b8a-3c2f-4e1d-8a7b-6c5d4e3f2a1b"]);
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web", requestId: "not-a-uuid" })))).toBe("/repos");
    startRefusal = new Error("Render 503");
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/repos?result=recipe_not_started&repo=acme%2Fweb");
  });

  test("a signed-out caller cannot start a recipe read", async () => {
    signedIn = null;
    expect(await redirectOf(refreshRecipe(form({ repo: "acme/web" })))).toBe("/sign-in");
    expect(starts).toEqual([]);
  });

  test("Add stores GitHub's spelling of the name", async () => {
    await redirectOf(addRepository(form({ repo: "acme/api" })));
    expect(await registered()).toEqual([["Acme/API", true]]);
  });

  test("Add refuses a repo the App does not reach, whatever the form says", async () => {
    expect(await redirectOf(addRepository(form({ repo: "evil/elsewhere" })))).toBe("/repos?result=not_reachable&repo=evil%2Felsewhere");
    expect(await redirectOf(addRepository(form({ repo: "not a repo" })))).toBe("/repos");
    expect(await registered()).toEqual([]);
  });

  test("Add writes nothing when no App is stored or GitHub fails", async () => {
    app = null;
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=no_app&repo=acme%2Fweb");
    app = gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: async () => Response.json({ message: "down" }, { status: 503 }) });
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=unreachable&repo=acme%2Fweb");
    expect(await registered()).toEqual([]);
  });

  test("Disable and Enable flip a registered repo", async () => {
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=disabled&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", false]]);
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })))).toBe("/repos?result=enabled&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
  });

  test("Enable refuses a repo the App no longer reaches, and Disable still works for it", async () => {
    await redirectOf(addRepository(form({ repo: "acme/web" })));
    github.installations.delete("acme/web");
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=disabled&repo=acme%2Fweb");
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "true" })))).toBe("/repos?result=not_reachable&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", false]]);
  });

  test("Disable on an unregistered repo registers nothing", async () => {
    expect(await redirectOf(setRepositoryEnabled(form({ repo: "acme/web", enabled: "false" })))).toBe("/repos?result=not_registered&repo=acme%2Fweb");
    expect(await registered()).toEqual([]);
  });
});
