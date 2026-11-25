import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [log, seen] = process.argv.slice(2);
if (!log || !seen) throw new Error("usage: log-witness.ts <log> <seen-file>");

const end = Date.now() + 60_000;
while (Date.now() < end) {
  if (existsSync(log) && readFileSync(log, "latin1").includes('"driver.finished"')) {
    writeFileSync(seen, "this tool was alive after driver.finished was written");
    break;
  }
  await sleep(1);
}
