// Lint rules for the browser ES modules in web/js. Correctness-focused; formatting is Prettier's job.
import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  {
    files: ["web/js/**/*.js"],
    languageOptions: { ecmaVersion: 2023, sourceType: "module", globals: { ...globals.browser } },
    rules: {
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none" }],
      "no-implicit-globals": "error",
      "no-eval": "error",
      "no-new-func": "error",
      "eqeqeq": ["error", "smart"],
      "max-len": ["error", { code: 200, ignoreStrings: true, ignoreTemplateLiterals: true, ignoreComments: true }],
      "no-restricted-properties": ["error", { object: "document", property: "write", message: "Use DOM APIs." }],
    },
  },
];
