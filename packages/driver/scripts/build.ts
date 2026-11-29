import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
export const DIST = `${PACKAGE}dist`;

const ENTRIES = { "driver.mjs": "src/bin/main.ts", "report-mcp.mjs": "src/report-mcp/main.ts" } as const;
/** Sent inline with each read (`src/lens.ts`) and never installed, so it is not part of the driver bundle's sha. */
export const LENS = { name: "lens.mjs", entry: "src/bin/lens-main.ts" } as const;

async function bundle(entry: string, minify: boolean): Promise<string> {
  const result = await Bun.build({ entrypoints: [`${PACKAGE}${entry}`], target: "node", format: "esm", minify });
  if (!result.success) throw new AggregateError(result.logs, `bundling ${entry} failed`);
  const [output] = result.outputs;
  if (!output) throw new Error(`bundling ${entry} produced nothing`);
  return output.text();
}

export async function buildDriver(outDir = DIST): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const hash = createHash("sha256");
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const code = await bundle(entry, false);
    writeFileSync(`${outDir}/${name}`, code);
    hash.update(name).update("\0").update(code).update("\0");
  }
  writeFileSync(`${outDir}/${LENS.name}`, await bundle(LENS.entry, true));
  return hash.digest("hex").slice(0, 12);
}

export const BUILD_SCRIPT = fileURLToPath(import.meta.url);

if (import.meta.main) {
  const outDir = process.argv[2] ?? DIST;
  const sha = await buildDriver(outDir);
  console.log(`driver bundle ${sha} in ${outDir}: ${[...Object.keys(ENTRIES), LENS.name].map((name) => `${name} ${readFileSync(`${outDir}/${name}`).length} B`).join(", ")}`);
}
