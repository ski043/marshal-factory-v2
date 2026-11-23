import { migrate } from "./migrate";
import { createDatabase } from "./pool";
import { rebuild } from "./projections";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const [command] = process.argv.slice(2);
switch (command) {
  case "migrate":
    await migrate(url);
    console.log("migrations applied");
    break;
  case "rebuild": {
    const database = createDatabase(url, 1);
    try {
      console.log(`rebuilt projections from ${await rebuild(database.db)} events`);
    } finally {
      await database.end();
    }
    break;
  }
  default:
    throw new Error(`unknown command ${command ?? "(none)"}; expected migrate or rebuild`);
}
