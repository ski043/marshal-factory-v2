import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const PACKAGE = new URL("../", import.meta.url).pathname;
export const DIST = `${PACKAGE}dist`;

const ENTRIES = { "driver.mjs": "src/bin/main.ts", "report-mcp.mjs": "src/report-mcp/main.ts" } as const;

/** Builds both sandbox bundles (zod included, nothing external but node:*) and returns the content hash the host installs them under. */
export async function buildDriver(outDir = DIST): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const hash = createHash("sha256");
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const result = await Bun.build({ entrypoints: [`${PACKAGE}${entry}`], target: "node", format: "esm", minify: false });
    if (!result.success) throw new AggregateError(result.logs, `bundling ${entry} failed`);
    const [output] = result.outputs;
    if (!output) throw new Error(`bundling ${entry} produced nothing`);
    const code = await output.text();
    writeFileSync(`${outDir}/${name}`, code);
    hash.update(name).update("\0").update(code).update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export const BUILD_SCRIPT = new URL(import.meta.url).pathname;

if (import.meta.main) {
  const outDir = process.argv[2] ?? DIST;
  const sha = await buildDriver(outDir);
  console.log(`driver bundle ${sha} in ${outDir}: ${Object.keys(ENTRIES).map((name) => `${name} ${readFileSync(`${outDir}/${name}`).length} B`).join(", ")}`);
}
