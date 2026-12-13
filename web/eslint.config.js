const globals = require("globals");
const js = require("@eslint/js");

module.exports = [
  { ignores: ["node_modules/", "public/", "test-results/", "playwright-report/"] },
  js.configs.recommended,
  { files: ["**/*.js"], languageOptions: { sourceType: "commonjs", globals: { ...globals.node } } },
  { files: ["admin/**/*.js"], languageOptions: { sourceType: "script", globals: { ...globals.browser } } },
  { files: ["e2e/**/*.js"], languageOptions: { globals: { ...globals.browser, ...globals.node } } },
];
