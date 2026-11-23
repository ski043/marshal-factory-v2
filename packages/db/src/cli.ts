import { migrate } from "./migrate";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const [command] = process.argv.slice(2);
switch (command) {
  case "migrate":
    await migrate(url);
    console.log("migrations applied");
    break;
  default:
    throw new Error(`unknown command ${command ?? "(none)"}; expected migrate`);
}
