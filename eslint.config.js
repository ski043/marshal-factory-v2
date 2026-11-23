import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const PURE_CORE =
  "packages/core is pure: it may import only zod and its own files (./…). Take side effects (db, network, clock, env) as arguments instead.";

// Anything but zod or a sibling module; `../` would let core reach out of its own directory.
const NOT_CORE = "^(?!zod$|\\./)";
const TEST_NOT_CORE = "^(?!zod$|bun:test$|\\./)";

const coreBoundary = (allowed) => ({
  "no-restricted-imports": ["error", { patterns: [{ regex: allowed, message: PURE_CORE }] }],
  "no-restricted-syntax": [
    "error",
    { selector: "ImportExpression", message: PURE_CORE },
    { selector: "CallExpression[callee.name='require']", message: PURE_CORE },
  ],
  "no-restricted-globals": ["error", ...["process", "Buffer", "fetch", "require", "__dirname", "__filename"].map((name) => ({ name, message: PURE_CORE }))],
});

export default defineConfig([
  globalIgnores(["**/node_modules/**", "**/dist/**", "packages/db/drizzle/**"]),
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  { files: ["packages/core/**/*.ts"], rules: coreBoundary(NOT_CORE) },
  { files: ["packages/core/**/*.test.ts"], rules: coreBoundary(TEST_NOT_CORE) },
]);
