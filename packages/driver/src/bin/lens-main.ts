import { lensMain } from "./lens";

process.stdout.write(`${lensMain(process.argv.slice(2), process.env)}\n`);
