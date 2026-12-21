// eslint-plugin-raycast-harness: the ESLint half of raycast-harness, for extensions that run lint
// with a TypeScript parser (the `rx shortcuts check` text scan is the parser-free path). `rx lint`
// runs the recommended config over an extension that has not adopted the plugin.
//
//   import raycastHarness from "@chrismessina/raycast-harness/eslint-plugin";
//   export default [raycastHarness.configs.recommended];
//
// or pick rules: `plugins: { "raycast-harness": raycastHarness }` and
// `"raycast-harness/no-ambiguous-shortcut": ["error", { table: ".cache/shortcuts.json" }]`.
// The rules that compare against Keyboard.Shortcut.Common take an explicit `table` path written by
// `rx shortcuts runtime`; no table ships with the package.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import copyErrorPairing from "./rules/copy-error-pairing.mjs";
import dropdownRemembersChoice from "./rules/dropdown-remembers-choice.mjs";
import listNeedsEmptyView from "./rules/list-needs-empty-view.mjs";
import noAccessoriesBesideDetail from "./rules/no-accessories-beside-detail.mjs";
import noAmbiguousShortcut from "./rules/no-ambiguous-shortcut.mjs";
import noMultilineEmptyviewDescription from "./rules/no-multiline-emptyview-description.mjs";
import noToastHideInCleanup from "./rules/no-toast-hide-in-cleanup.mjs";
import toastCopyLength from "./rules/toast-copy-length.mjs";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

const rules = {
  "no-multiline-emptyview-description": noMultilineEmptyviewDescription,
  "no-ambiguous-shortcut": noAmbiguousShortcut,
  "copy-error-pairing": copyErrorPairing,
  "no-toast-hide-in-cleanup": noToastHideInCleanup,
  "toast-copy-length": toastCopyLength,
  "no-accessories-beside-detail": noAccessoriesBesideDetail,
  "dropdown-remembers-choice": dropdownRemembersChoice,
  "list-needs-empty-view": listNeedsEmptyView,
};

/** Rules about how a view reads rather than whether it works: a warning, never an error. */
const ADVISORY = new Set(["toast-copy-length", "no-accessories-beside-detail", "dropdown-remembers-choice", "list-needs-empty-view"]);

/**
 * @typedef {{
 *   meta: { name: string, version: string },
 *   rules: Record<keyof typeof rules, import("eslint").Rule.RuleModule>,
 *   configs: { recommended: import("eslint").Linter.Config },
 * }} Plugin
 */

/** @type {Plugin} */
const plugin = {
  meta: { name: "eslint-plugin-raycast-harness", version: pkg.version },
  rules,
  configs: /** @type {Plugin["configs"]} */ ({}),
};

/** @type {import("eslint").Linter.Config} */
const recommended = {
  name: "raycast-harness/recommended",
  plugins: { "raycast-harness": /** @type {import("eslint").ESLint.Plugin} */ (/** @type {unknown} */ (plugin)) },
  rules: Object.fromEntries(Object.keys(rules).map((r) => [`raycast-harness/${r}`, ADVISORY.has(r) ? "warn" : "error"])),
};
plugin.configs.recommended = recommended;

export default plugin;
