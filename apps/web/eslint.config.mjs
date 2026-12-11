import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Vendored, minified copies of transformers.js and its WebAssembly runtime (see scripts/copy-browser-llm.mjs).
    "public/browser-llm/transformers.min.js",
    "public/browser-llm/ort-wasm-*",
  ]),
  {
    // The in-browser model's worker is a plain module worker, served as it is.
    files: ["public/browser-llm/worker.js"],
    languageOptions: { globals: { self: "readonly" } },
  },
]);

export default eslintConfig;
