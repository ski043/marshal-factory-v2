import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const PURE_CORE =
  "packages/core is pure: it may import only zod and its own files (./…). Take side effects (db, network, clock, env) as arguments instead.";

const ZOD_OR_SIBLING_ONLY = "^(?!zod$|\\./)";
const ZOD_BUN_TEST_OR_SIBLING_ONLY = "^(?!zod$|bun:test$|\\./)";

const coreBoundary = (allowed) => ({
  "no-restricted-imports": ["error", { patterns: [{ regex: allowed, message: PURE_CORE }] }],
  "no-restricted-syntax": [
    "error",
    { selector: "ImportExpression", message: PURE_CORE },
    { selector: "CallExpression[callee.name='require']", message: PURE_CORE },
  ],
  "no-restricted-globals": ["error", ...["process", "Buffer", "fetch", "require", "__dirname", "__filename"].map((name) => ({ name, message: PURE_CORE }))],
});

const ONE_GATE = "Pages and server actions learn who is signed in from requireOwner() in apps/web/src/owner.ts, which re-checks the owner on every request.";

export default defineConfig([
  globalIgnores(["**/node_modules/**", "**/dist/**", "packages/db/drizzle/**", "**/.next/**", "**/next-env.d.ts"]),
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  { files: ["packages/core/**/*.ts"], rules: coreBoundary(ZOD_OR_SIBLING_ONLY) },
  { files: ["packages/core/**/*.test.ts"], rules: coreBoundary(ZOD_BUN_TEST_OR_SIBLING_ONLY) },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/auth.ts", "apps/web/src/**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", { selector: "MemberExpression[property.name='getSession']", message: ONE_GATE }] },
  },
]);
