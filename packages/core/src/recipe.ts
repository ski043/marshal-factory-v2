import { z } from "zod";
import { matchesAny } from "./globs";
import { LLM_TOKEN_PATTERN } from "./llm";

export const RECIPE_PATH = ".factory/setup.json";

/**
 * Where a job's sandbox holds the recipe while it is only on the onboarding PR, so main, and the
 * job's worktree, have none; checks read it when the worktree has no RECIPE_PATH.
 */
export const UNMERGED_RECIPE_PATH = "/factory/recipe.json";

/** Changes to these invalidate a warm image when the recipe names no warmKey of its own. */
export const DEFAULT_WARM_KEY = [
  "**/bun.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/requirements*.txt",
  "**/poetry.lock",
  "**/uv.lock",
  "**/Pipfile.lock",
  "**/Gemfile.lock",
  "**/go.sum",
  "**/Cargo.lock",
] as const;

const command = z.string().trim().min(1, "A command can't be empty.").max(2000);
const version = z
  .string()
  .trim()
  .regex(/^\d+(\.\d+){0,2}$/, "Pin a runtime as a version number such as 22 or 1.4.4.");

export const CHECKS = ["test", "lint", "typecheck", "build"] as const;
export type CheckName = (typeof CHECKS)[number];

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const envVarSchema = z.object({
  name: z.string().regex(ENV_NAME, "Name an env var with letters, digits and underscores."),
  purpose: z.string().trim().max(300),
  required: z.boolean(),
});
export type EnvVar = z.infer<typeof envVarSchema>;

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A top-level label with a letter in it, so an IPv4 address is not a host name. */
const HOST_NAME = new RegExp(`^(?:${HOST_LABEL}\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$`);
const host = z.string().max(253).regex(HOST_NAME, "Name a host as a lowercase domain such as pypi.org, without a wildcard, scheme, port or IP address.");

/** Names a recipe that `canonicalRecipe` produced: sha256 over that text, in hex. */
export const RecipeHash = z.string().regex(/^[0-9a-f]{64}$/, "expected a sha256 hex digest").brand<"RecipeHash">();
export type RecipeHash = z.infer<typeof RecipeHash>;

export const recipeSchema = z
  .object({
    /** apt packages. */
    system: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9+.-]*$/, "Name apt packages by their package name."))
      .max(100)
      .optional(),
    /** Installed only when the sandbox lacks them or has another version. */
    runtimes: z.object({ node: version.optional(), bun: version.optional(), python: version.optional() }).strict().optional(),
    setup: z.array(command).max(50),
    checks: z.object({ test: command.optional(), lint: command.optional(), typecheck: command.optional(), build: command.optional() }).strict(),
    env: z.array(envVarSchema).max(50).optional(),
    warmKey: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    /** Hosts setup and checks reach beyond the factory's own, such as a private registry. */
    hosts: z.array(host).max(30).optional(),
  })
  .strict();
export type Recipe = z.infer<typeof recipeSchema>;

export type RecipeParse = { ok: true; recipe: Recipe } | { ok: false; error: string };

/** The recipe in a setup.json's text, or why it is not one. */
export function parseRecipe(text: string): RecipeParse {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: `${RECIPE_PATH} is not valid JSON.` };
  }
  if (json && typeof json === "object" && "services" in json) {
    return { ok: false, error: `${RECIPE_PATH} lists services, which the factory does not run yet; drop them and start them in setup if a check needs one.` };
  }
  const parsed = recipeSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${RECIPE_PATH}: ${issue?.path.join(".") || "recipe"}: ${issue?.message ?? "invalid"}` };
  }
  return { ok: true, recipe: parsed.data };
}

/** What a read of RECIPE_PATH found: a recipe, a file that is not one, or no file. */
export type RecipeRead = { kind: "ok"; recipe: Recipe } | { kind: "invalid"; error: string } | { kind: "none" };

/** `text` is the file's content, or null when the repo has no RECIPE_PATH. */
export function recipeRead(text: string | null): RecipeRead {
  if (text === null) return { kind: "none" };
  const parsed = parseRecipe(text);
  return parsed.ok ? { kind: "ok", recipe: parsed.recipe } : { kind: "invalid", error: parsed.error };
}

export const warmKeyOf = (recipe: Recipe) => [...(recipe.warmKey ?? DEFAULT_WARM_KEY), RECIPE_PATH];

/** Whether a push touching these files makes the warm image stale. */
export const warmKeyTouched = (recipe: Recipe | undefined, files: readonly string[]) =>
  files.some((file) => file === RECIPE_PATH || matchesAny(file, recipe ? warmKeyOf(recipe) : DEFAULT_WARM_KEY));

/**
 * Whether a push to main may have changed the recipe or its warm snapshot's files, so main is read again; null is a push
 * whose file list GitHub did not send whole.
 */
export const mainPushTouches = (recipe: Recipe | undefined, touched: readonly string[] | null) => touched === null || warmKeyTouched(recipe, touched);

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
      : value;

/** The same text for recipes that mean the same, whatever their key order; a hash of it names the warm snapshot. */
export const canonicalRecipe = (recipe: Recipe) => JSON.stringify(canonical(recipe));

export const requiredEnv = (recipe: Recipe | undefined) => (recipe?.env ?? []).filter((e) => e.required).map((e) => e.name);

/** The required env names no secret has been saved for yet. */
export const missingEnv = (recipe: Recipe | undefined, set: readonly string[]) => requiredEnv(recipe).filter((name) => !set.includes(name));

/**
 * The saved secrets a recipe's setup receives: the ones its `env` names, or every saved one when it names none, so a
 * repo can use secrets before its recipe lists them.
 */
export function setupSecretNames(recipe: Recipe | undefined, saved: readonly string[]): string[] {
  const listed = recipe?.env ?? [];
  return listed.length === 0 ? [...saved] : saved.filter((name) => listed.some((e) => e.name === name));
}

export function missingSecretsStep(missing: readonly string[]): string {
  const step = `required secrets are not saved: ${missing.join(", ")}`;
  return step.length <= 200 ? step : `${step.slice(0, 199)}…`;
}

/** Values shorter than this are neither redacted from logs nor looked for on disk: too many innocent strings match them. */
export const SECRET_MIN_LENGTH = 8;

export const SecretName = z.string().max(128).regex(ENV_NAME);

/** One line, because the leak scan and the redaction match a value line by line, and setup's environment holds no NUL. */
export const SecretValue = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !/[\r\n\0]/.test(value));

/** Replaces each secret value in the text, longest first, so a value that contains another leaves no part behind. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const values = [...new Set(secrets.filter((s) => s.length >= SECRET_MIN_LENGTH))].sort((a, b) => b.length - a.length);
  return values.reduce((out, value) => out.split(value).join("[redacted]"), text);
}

// btoa takes Latin-1, so UTF-8 bytes go through as char codes; core avoids Node's Buffer to run anywhere.
const b64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(""));
const run = (text: string) => `bash -c "$(echo ${b64(text)} | base64 -d)"`;

const UV_PYTHON_DIR = "/opt/uv-python";

/** A grep that passes when a `--version` line is the pin or a patch of it: 1.2 matches 1.2.4, not 1.20. */
export const versionIs = (prefix: string, pin: string) => `grep -q '^${prefix}${pin.replaceAll(".", "\\.")}\\(\\.\\|$\\)'`;

const pythonIs = (pin: string) => versionIs("Python ", pin);

/** Fails the build when python3 on PATH is not the pinned version, whatever the install did. */
export const pythonPinCheck = (pin: string) =>
  `python3 --version 2>&1 | ${pythonIs(pin)} || { echo "python3 is $(python3 --version 2>&1), not the pinned ${pin}"; exit 13; }`;

function runtimeSteps(runtimes: Recipe["runtimes"]) {
  const steps: string[] = [];
  if (runtimes?.node) {
    const major = runtimes.node.split(".")[0]!;
    steps.push(
      `if ! node --version 2>/dev/null | grep -q '^v${major}\\.'; then curl -fsSL https://deb.nodesource.com/setup_${major}.x | bash - && apt-get install -y --no-install-recommends nodejs || exit 11; fi`,
    );
  }
  if (runtimes?.bun) {
    steps.push(`if ! bun --version 2>/dev/null | ${versionIs("", runtimes.bun)}; then curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v${runtimes.bun} || exit 12; fi`);
  }
  if (runtimes?.python) {
    const pin = runtimes.python;
    const uv = `UV_PYTHON_INSTALL_DIR=${UV_PYTHON_DIR} UV_PYTHON_PREFERENCE=only-managed uv`;
    steps.push(
      `if ! python3 --version 2>/dev/null | ${pythonIs(pin)}; then { command -v uv > /dev/null || curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh; } && ${uv} python install ${pin} && ln -sf "$(${uv} python find ${pin})" /usr/local/bin/python3 && ln -sf /usr/local/bin/python3 /usr/local/bin/python && hash -r || exit 13; fi`,
      pythonPinCheck(pin),
    );
  }
  return steps;
}

const DEBIAN_MIRROR = "deb.debian.org";
const GITHUB_RELEASES = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];

/** The hosts each install in `runtimeSteps` downloads from; NodeSource's setup runs apt, so it needs the Debian mirror too. */
const RUNTIME_HOSTS = {
  node: ["deb.nodesource.com", DEBIAN_MIRROR],
  bun: ["bun.sh", ...GITHUB_RELEASES],
  python: ["astral.sh", "releases.astral.sh", ...GITHUB_RELEASES],
} as const satisfies Record<keyof NonNullable<Recipe["runtimes"]>, readonly string[]>;

/**
 * Every host a sandbox running this recipe's setup must reach beyond the factory's own: the recipe's `hosts`, the
 * installers of its pinned runtimes, and the Debian mirror for `system`. The base image's apt sources point at deb.debian.org.
 */
export function recipeEgress(recipe: Recipe): string[] {
  const runtimes = Object.entries(recipe.runtimes ?? {}).flatMap(([name, pin]) => (pin ? RUNTIME_HOSTS[name as keyof typeof RUNTIME_HOSTS] : []));
  const system = recipe.system?.length ? [DEBIAN_MIRROR] : [];
  return [...new Set([...(recipe.hosts ?? []), ...runtimes, ...system])].sort();
}

/** Where the build script keeps its log, exit code and check results in the sandbox. */
export const BUILD_DIR = "/work/onboarding";
export const BUILD_FILES = { script: `${BUILD_DIR}/build.sh`, log: `${BUILD_DIR}/build.log`, code: `${BUILD_DIR}/build.code`, checks: `${BUILD_DIR}/checks.tsv` } as const;

/** Exit codes the build script uses, so a failure names its step. 124 and 137 come from the `timeout` a job sandbox runs it under. */
export const BUILD_EXIT: Record<number, string> = {
  10: "installing the system packages failed",
  11: "installing the pinned Node failed",
  12: "installing the pinned Bun failed",
  13: "installing the pinned Python failed",
  20: "a setup command failed",
  124: "setup ran past its time limit",
  137: "setup was killed",
};

export const buildStepOf = (exitCode: number) => BUILD_EXIT[exitCode] ?? `setup exited ${exitCode}`;

/**
 * The egress allow-list admits HTTPS only, and provision/base.sh moves Debian's sources to HTTPS only when it installs
 * git itself, so an image that ships git keeps http ones. security.debian.org is not on the list; deb.debian.org serves
 * the same debian-security suite.
 */
const APT_OVER_HTTPS = String.raw`for src in /etc/apt/sources.list /etc/apt/sources.list.d/*; do [ -f "$src" ] && sed -i 's#http://\(deb\|security\)\.debian\.org/#https://deb.debian.org/#g' "$src"; done`;

const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const q = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

export interface SetupSecrets {
  file: string;
  names: readonly string[];
}

/** The shell variable a secret is held in while the script runs, so a secret named PATH or IFS cannot change root's shell. */
const secretVar = (name: string) => `factory_secret_${name}`;

function envName(name: string): string {
  if (!ENV_NAME.test(name)) throw new Error(`${JSON.stringify(name)} is not an env name`);
  return name;
}

/**
 * runuser keeps root's environment, so HOME is set to the agent's: caches a setup command writes there are the agent's to
 * use. Secrets are unexported shell variables, so root's own steps never see them; each setup command gets the named
 * ones, and only those, in its environment.
 */
function commandShell(user: string | null, secrets: SetupSecrets | null): string[] {
  if (user !== null && !USER_NAME.test(user)) throw new Error(`${JSON.stringify(user)} is not a user name`);
  const lines = user ? [`agent_home=$(getent passwd ${user} | cut -d: -f6)`] : [];
  if (secrets) lines.push(`if [ -e ${q(secrets.file)} ]; then . ${q(secrets.file)}; rm -f ${q(secrets.file)}; fi`);
  const passed = (secrets?.names ?? []).map(envName).map((name) => `\${${secretVar(name)}+"${name}=$${secretVar(name)}"}`);
  const env = [...(user ? [`HOME="$agent_home"`, `USER=${user}`, `LOGNAME=${user}`] : []), ...passed].join(" ");
  if (user) lines.push(`as_agent() { runuser -u ${user} -- env ${env} "$@"; }`);
  else if (env) lines.push(`as_agent() { env ${env} "$@"; }`);
  return lines;
}

export const secretsFile = (secrets: readonly { name: string; value: string }[]) => secrets.map(({ name, value }) => `${secretVar(envName(name))}=${q(value)}\n`).join("");

/**
 * The script a build sandbox runs in the repo: system packages, missing runtimes, then each setup
 * command, stopping at the first that fails. With `checks`, every check command runs after and its
 * exit code goes to checks.tsv; a failing check does not fail the build. Commands travel base64
 * encoded, so no quoting in them can break the script. It runs as root; with a `user`, the setup and
 * check commands run as that user, so what they install in the checkout belongs to the agent.
 */
export function buildScript(recipe: Recipe, repoDir: string, { checks, user, secrets = null }: { checks: boolean; user: string | null; secrets?: SetupSecrets | null }) {
  const lines = ["#!/bin/bash", "set -uo pipefail", "export DEBIAN_FRONTEND=noninteractive", `cd ${q(repoDir)} || exit 20`];
  const shell = commandShell(user, secrets);
  lines.push(...shell);
  const as = agentPrefix(shell);
  if (recipe.system?.length || recipe.runtimes?.node) lines.push(APT_OVER_HTTPS);
  if (recipe.system?.length) lines.push(`apt-get update && apt-get install -y --no-install-recommends ${recipe.system.join(" ")} || exit 10`);
  lines.push(...runtimeSteps(recipe.runtimes));
  recipe.setup.forEach((cmd, i) => lines.push(`echo "== setup ${i + 1}: $(echo ${b64(cmd)} | base64 -d)"`, `${as}${run(cmd)} || { st=$?; echo "== setup ${i + 1} exited $st"; exit 20; }`));
  if (checks) {
    lines.push(`: > ${BUILD_FILES.checks}`);
    for (const name of CHECKS) {
      const cmd = recipe.checks[name];
      if (!cmd) continue;
      lines.push(`echo "== check ${name}"`, `${as}${run(cmd)}; printf '%s\\t%s\\n' ${name} $? >> ${BUILD_FILES.checks}`);
    }
  }
  lines.push("exit 0");
  return `${lines.join("\n")}\n`;
}

const agentPrefix = (shell: readonly string[]) => (shell.some((line) => line.startsWith("as_agent()")) ? "as_agent " : "");

/** What `timeout` exits with when it stopped a check: 124 at the limit, 137 when the check outlived the kill grace too. */
export const CHECK_STOPPED_EXITS: readonly number[] = [124, 137];

/**
 * One check command in the repo, run as buildScript runs a setup command: as the `user`, with the named secrets from the
 * root-only file, which the script sources and removes before anything else. `timeout` runs as that user too, so it stops
 * the whole check. Stderr joins stdout, so the output reads in order.
 */
export function checkScript(command: string, repoDir: string, { user, secrets = null, limitSeconds }: { user: string | null; secrets?: SetupSecrets | null; limitSeconds: number }) {
  const shell = commandShell(user, secrets);
  return `${["#!/bin/bash", "set -uo pipefail", "exec 2>&1", ...shell, `cd ${q(repoDir)} || exit 20`, `${agentPrefix(shell)}timeout -k 10 ${limitSeconds} ${run(command)}`].join("\n")}\n`;
}

export function parseCheckResults(text: string | null, recipe: Recipe) {
  return (text ?? "")
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((parts): parts is [CheckName, string] => parts.length === 2 && (CHECKS as readonly string[]).includes(parts[0]!))
    .map(([name, code]) => ({ name, command: recipe.checks[name] ?? "", ok: code.trim() === "0", ...(code.trim() !== "0" && { note: `exited ${code.trim()}` }) }));
}

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const LLM_TOKENS = new RegExp(LLM_TOKEN_PATTERN.source, "g");

export function scrubCredentials(text: string, envNames: readonly string[] = []) {
  let out = text.replace(PEM_BLOCK, "[redacted]");
  for (const name of envNames) out = out.replace(new RegExp(`(${name}\\s*[=:]\\s*)("[^"]*"|'[^']*'|\\S+)`, "g"), "$1[redacted]");
  return out
    .replace(/((?:bearer|basic|token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(LLM_TOKENS, "[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[abp]-)[A-Za-z0-9_-]{10,}/g, "[redacted]");
}

export const SETUP_EXCERPT_MAX = 4_000;

/** NUL and lone surrogates, which Postgres jsonb refuses. */
const UNSTORABLE = /\u0000|\p{Cs}/gu;

/**
 * The scrubbed end of a failed setup's log, for the owner, storable in an event: every secret value setup was given is redacted,
 * and so are the recipe's env names wherever they are set. The unstorable characters go first, so one placed inside a secret
 * cannot split it past the redaction.
 */
export function setupExcerpt(log: string, recipe: Recipe, secrets: readonly string[] = []): string {
  const tail = logExcerpt(redactSecrets(log.replace(UNSTORABLE, ""), secrets), (recipe.env ?? []).map((e) => e.name)).slice(-SETUP_EXCERPT_MAX);
  return /^[\udc00-\udfff]/.test(tail) ? tail.slice(1) : tail;
}

export function logExcerpt(text: string, envNames: readonly string[] = [], maxLines = 25) {
  return scrubCredentials(text, envNames)
    .replace(/\b[A-Za-z0-9_+/=-]{40,}\b/g, "[redacted]")
    .trimEnd()
    .split("\n")
    .slice(-maxLines)
    .join("\n");
}
