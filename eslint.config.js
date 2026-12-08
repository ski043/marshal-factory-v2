import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const PURE_CORE =
  "packages/core is pure: it may import only zod and its own files (./…). Take side effects (db, network, clock, env) as arguments instead.";
const PURE_EVENTS =
  "packages/events is pure: it may import only zod, @factory/core and its own files (./…). The driver bundle and the web client both load it.";

const ZOD_OR_SIBLING_ONLY = "^(?!zod$|\\./)";
const ZOD_BUN_TEST_OR_SIBLING_ONLY = "^(?!zod$|bun:test$|\\./)";
const ZOD_CORE_OR_SIBLING_ONLY = "^(?!zod$|@factory/core$|\\./)";
const ZOD_CORE_BUN_TEST_OR_SIBLING_ONLY = "^(?!zod$|@factory/core$|bun:test$|\\./)";

const pureBoundary = (allowed, message) => ({
  "no-restricted-imports": ["error", { patterns: [{ regex: allowed, message }] }],
  "no-restricted-syntax": [
    "error",
    { selector: "ImportExpression", message },
    { selector: "CallExpression[callee.name='require']", message },
  ],
  "no-restricted-globals": ["error", ...["process", "Buffer", "fetch", "require", "__dirname", "__filename"].map((name) => ({ name, message }))],
});

const SANDBOX_SIDE =
  "The driver bundles run inside the untrusted sandbox: they may not import @factory/db or @factory/sandbox, which hold the factory's credentials and clients.";
const HOST_SIDE = "packages/driver/src/host.ts runs on the Workflow side: it speaks to the driver only through the commands in ./protocol, never by importing ./bin.";

const WEB_WRITES =
  "apps/web writes events only through claimJob, dispatchTurn and reviveTurn: append, appendTurnLines, recordTurnFact and moveStage belong to the Workflow side.";
const WEB_CREDENTIALS =
  "apps/web never unseals a credential that writes: unsealConnection, unsealRepoSecrets, sourceOutbound and unseal belong to the Workflow side. The Connect screen reads only listConnections, /repos only listRepoSecrets, and account linking only sourceInbound.";
const WEB_SLACK_MESSAGES =
  "apps/web never writes slack_messages: slackSync claims, posts, edits and resolves notifications, so one writer keeps each message and its row in step. The web app reads slackMessageById, slackDestination and slackDeliveryHealth.";
const WEB_SANDBOX =
  "apps/web reads a sandbox only through createLens (@factory/driver/lens): three typed reads and no upload. SandboxClient and driverHost can exec and write, which belongs to Workflow tasks.";
const WEB_RAW_API = "apps/web/src/services.ts is the one place that holds the raw sandbox API, to build the Lens from it.";
const WEB_SOURCE_LINK =
  "apps/web may not import @factory/sources/link or @factory/sources/slack-api: a source link and the Slack Web API client write to the source with its credentials, which belongs to Workflow tasks. The web app parses deliveries with @factory/sources.";
const WEB_BY_NAME ="apps/web imports a package by its @factory name, so the boundary rules above apply to it.";

const webImports = (sandbox) => [
  "error",
  {
    paths: [
      { name: "@factory/db", importNames: ["append", "appendTurnLines", "recordTurnFact", "moveStage"], message: WEB_WRITES },
      { name: "@factory/db", importNames: ["unsealConnection", "unsealRepoSecrets", "sourceOutbound", "unseal"], message: WEB_CREDENTIALS },
      {
        name: "@factory/db",
        importNames: ["claimSlackMessage", "reopenSlackMessage", "openSlackMessage", "editSlackMessage", "resolveSlackMessage", "failSlackMessage", "retryStuckSlackMessages"],
        message: WEB_SLACK_MESSAGES,
      },
      sandbox,
    ],
    patterns: [
      { regex: "^@factory/driver(?!/lens$)", message: WEB_SANDBOX },
      { regex: "^@factory/sources/(link|slack-api)$", message: WEB_SOURCE_LINK },
      { regex: "^\\.{1,2}/(.*/)?packages/", message: WEB_BY_NAME },
    ],
  },
];
const WEB_DYNAMIC = [
  { selector: "ImportExpression[source.value=/^@factory\\/(sandbox|driver)(\\/|$)/]", message: WEB_SANDBOX },
  { selector: "ImportExpression[source.value=/^@factory\\/sources\\/(link|slack-api)$/]", message: WEB_SOURCE_LINK },
  { selector: "ImportExpression[source.type!='Literal']", message: WEB_BY_NAME },
  { selector: "CallExpression[callee.name='require']", message: WEB_BY_NAME },
];

const ACTION_GATE = 'A server action is a public endpoint: its first statement must be `await requirePrincipal()` or `await requireCan("<action>")`.';

const isGate = (call) =>
  call.type === "CallExpression" &&
  ((call.callee.name === "requirePrincipal" && call.arguments.length === 0) ||
    (call.callee.name === "requireCan" && call.arguments.length === 1 && call.arguments[0].type === "Literal" && typeof call.arguments[0].value === "string"));

const startsWithGate = (statement) => {
  const expression = statement?.type === "VariableDeclaration" ? statement.declarations[0]?.init : statement?.type === "ExpressionStatement" ? statement.expression : null;
  return expression?.type === "AwaitExpression" && isGate(expression.argument);
};

const actionsRequirePrincipal = {
  meta: { type: "problem", schema: [] },
  create(context) {
    const program = context.sourceCode.ast;
    if (!program.body.some((node) => node.type === "ExpressionStatement" && node.directive === "use server")) return {};
    const check = (fn, node) => {
      if (fn.type !== "FunctionDeclaration" && fn.type !== "FunctionExpression" && fn.type !== "ArrowFunctionExpression") return;
      if (fn.body.type !== "BlockStatement" || !startsWithGate(fn.body.body[0])) context.report({ node, message: ACTION_GATE });
    };
    return {
      "ExportNamedDeclaration > FunctionDeclaration"(node) {
        check(node, node);
      },
      "ExportNamedDeclaration > VariableDeclaration > VariableDeclarator"(node) {
        if (node.init) check(node.init, node);
      },
    };
  },
};

const RAW_HTML = "apps/web renders text, never HTML: sandbox output and other untrusted strings reach the page only as React text children.";

const ONE_GATE = "Pages and server actions learn who is signed in from requirePrincipal() or requireCan() in apps/web/src/principal.ts, which re-run the admission check on every request.";

export default defineConfig([
  globalIgnores(["**/node_modules/**", "**/dist/**", "packages/db/drizzle/**", "**/.next/**", "**/next-env.d.ts", ".verify/**"]),
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  { files: ["packages/core/**/*.ts"], rules: pureBoundary(ZOD_OR_SIBLING_ONLY, PURE_CORE) },
  { files: ["packages/core/**/*.test.ts"], rules: pureBoundary(ZOD_BUN_TEST_OR_SIBLING_ONLY, PURE_CORE) },
  { files: ["packages/events/**/*.ts"], rules: pureBoundary(ZOD_CORE_OR_SIBLING_ONLY, PURE_EVENTS) },
  { files: ["packages/events/**/*.test.ts"], rules: pureBoundary(ZOD_CORE_BUN_TEST_OR_SIBLING_ONLY, PURE_EVENTS) },
  {
    files: ["packages/driver/src/bin/**/*.ts", "packages/driver/src/report-mcp/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [{ regex: "^@factory/(db|sandbox)(/|$)", message: SANDBOX_SIDE }] }] },
  },
  {
    files: ["packages/driver/src/host.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: [{ regex: "^\\./bin/", message: HOST_SIDE }] }] },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/auth.ts", "apps/web/src/**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "MemberExpression[property.name='getSession']", message: ONE_GATE },
        { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: RAW_HTML },
        ...WEB_DYNAMIC,
      ],
    },
  },
  { files: ["apps/web/src/auth.ts"], rules: { "no-restricted-syntax": ["error", ...WEB_DYNAMIC] } },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/**/*.test.ts"],
    rules: { "no-restricted-imports": webImports({ name: "@factory/sandbox", message: `${WEB_SANDBOX} ${WEB_RAW_API}` }) },
  },
  {
    files: ["apps/web/src/services.ts"],
    rules: { "no-restricted-imports": webImports({ name: "@factory/sandbox", importNames: ["SandboxClient"], message: WEB_SANDBOX }) },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/**/*.test.ts", "apps/web/src/app/sign-in/**"],
    plugins: { factory: { rules: { "actions-require-principal": actionsRequirePrincipal } } },
    rules: { "factory/actions-require-principal": "error" },
  },
]);
