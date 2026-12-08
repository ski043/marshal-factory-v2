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

mock.module("../../../principal", () => ({
  requireCan: async () => signedIn ?? redirect("/sign-in"),
}));
mock.module("../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
}));
mock.module("../../../github/app", () => ({ storedApp: async () => app }));

const { addRepository, setRepositoryEnabled } = await import("./actions");

const form = (fields: Record<string, string>) => {
  const data = new FormData();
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

  test("Add registers a repo the App reaches, enabled", async () => {
    expect(await redirectOf(addRepository(form({ repo: "acme/web" })))).toBe("/repos?result=added&repo=acme%2Fweb");
    expect(await registered()).toEqual([["acme/web", true]]);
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
