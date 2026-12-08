import { RepoFullName } from "@factory/core";
import { resealConnections } from "./connections";
import { resealGitHubApp } from "./github-app";
import { resealRepoSecrets } from "./repo-secrets";
import { migrate } from "./migrate";
import { createDatabase } from "./pool";
import { checkRebuild, rebuild } from "./projections";
import { seedRepo } from "./repos";
import { sealingKeysFrom } from "./sealed";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const [command] = process.argv.slice(2);
switch (command) {
  case "migrate": {
    await migrate(url);
    console.log("migrations applied");
    const seed = process.env.FACTORY_DEMO_REPO;
    if (seed) {
      const database = createDatabase(url, 1);
      try {
        await seedRepo(database.db, RepoFullName.parse(seed));
        console.log(`repo ${seed} registered`);
      } finally {
        await database.end();
      }
    }
    break;
  }
  case "rebuild": {
    const database = createDatabase(url, 1);
    try {
      if (process.argv.includes("--check")) {
        const check = await checkRebuild(database.db);
        console.log(JSON.stringify(check, null, 2));
        if (check.tables.some((t) => Object.keys(t.differing).length > 0)) process.exitCode = 1;
        break;
      }
      console.log(`rebuilt projections from ${await rebuild(database.db)} events`);
    } finally {
      await database.end();
    }
    break;
  }
  case "reseal": {
    const keys = sealingKeysFrom(process.env);
    const database = createDatabase(url, 1);
    try {
      console.log(`github_app.secrets: ${await resealGitHubApp(database.db, keys)}`);
      console.log(`connections.secret: ${JSON.stringify(await resealConnections(database.db, keys))}`);
      console.log(`repo_secrets.sealed: ${JSON.stringify(await resealRepoSecrets(database.db, keys))}`);
    } finally {
      await database.end();
    }
    break;
  }
  default:
    throw new Error(`unknown command ${command ?? "(none)"}; expected migrate, rebuild or reseal`);
}
