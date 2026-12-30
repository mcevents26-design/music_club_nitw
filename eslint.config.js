const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  // generated / vendored code and duplicated theme copies are not ours to lint
  { ignores: ["node_modules/**", ".turbo/**", "support.js", "image-slot.js", "music-club-home/**", "**/*.jsx"] },
  js.configs.recommended,
  {
    rules: {
      // `catch (e) {}` is used on purpose where a failure must not stop the caller (push, storage)
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unused-vars": ["error", { caughtErrors: "none", argsIgnorePattern: "^_" }],
    },
  },
  { files: ["api/**/*.js", "test/**/*.js", "gen-beat.js", "eslint.config.js"], languageOptions: { sourceType: "commonjs", globals: globals.node } },
  { files: ["db.js", "voice.js", "rainGlass.js"], languageOptions: { sourceType: "module", globals: globals.browser } },
  { files: ["supabase-config.js", "oblivion/**/*.js"], languageOptions: { sourceType: "script", globals: globals.browser } },
  { files: ["review-stats.js"], languageOptions: { sourceType: "script", globals: { ...globals.browser, module: "writable" } } },
  { files: ["sw.js"], languageOptions: { sourceType: "script", globals: globals.serviceworker } },
];
