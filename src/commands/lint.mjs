// `rx lint [--root <dir>]` (docs/commands.md § rx lint): the recommended rules of rx's ESLint
// plugin, run over an extension that has not adopted the plugin.
//
// It uses the extension's own `eslint` and `@typescript-eslint/parser` (both come with
// `@raycast/eslint-config`), so it runs code from the extension's node_modules, as `npm run lint`
// would. Like `--extension-typescript` (src/typescript.mjs), that is opt-in: without
// `--extension-eslint` nothing is loaded and the command is ERROR tooling. The extension's ESLint
// config is not loaded and its `eslint-disable` comments are not honored: rx reports, and the
// person reading decides. `rx gates` runs this as its report-only `rx-lint` step. One result per rule: PASS, or WARN (an
// advisory rule) or FAIL (a defect rule) with every site in the details.

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import plugin from "../../eslint-plugin/index.mjs";
import { RxError } from "../errors.mjs";
import { isDirectory } from "../util.mjs";

const SOURCE = /\.[cm]?[jt]sx?$/;
const NOT_SHIPPED_UI = /(^|\/)(__tests__|__mocks__|node_modules)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const PREFIX = "raycast-harness/";
// One pattern per extension: an `{a,b}` brace glob crashes eslint 9 when an npm override pairs its
// minimatch 3 with brace-expansion 5 (seen in three extensions, 2026-12-20).
const GLOBS = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"].map((e) => `**/*.${e}`);
/** Rule name → "error" or "warn", from the plugin's recommended config. */
const LEVELS = Object.fromEntries(Object.entries(plugin.configs.recommended.rules ?? {}).map(([id, level]) => [id.slice(PREFIX.length), level]));

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "lint",
  summary: "rx's own ESLint rules over an extension's source: toast length, accessories beside an open detail pane, dropdown memory, empty views, Copy Error pairing",
  root: "required",
  flags: {
    "--root": { type: "string", value: "<dir>", help: "extension root" },
    "--extension-eslint": { type: "boolean", help: "load and run the extension's installed eslint and @typescript-eslint/parser (its code runs, as `npm run lint` would); required" },
  },
  network: "none",
  state: "none (writes nothing). With --extension-eslint it runs the extension's installed eslint and @typescript-eslint/parser, as `npm run lint` would; it does not load the extension's ESLint config",
  checks: Object.fromEntries(Object.entries(plugin.rules).map(([name, rule]) => [name, {
    description: rule.meta?.docs?.description ?? name,
    levels: LEVELS[name] === "warn" ? ["PASS", "WARN", "N/A"] : ["PASS", "FAIL", "N/A"],
  }])),
  data: {
    files: "number of source files under src/ that were linted (tests, mocks and .d.ts files are left out)",
    eslint: "string | null — version of the extension's eslint; null when there was nothing to lint",
  },
  examples: ["rx lint --extension-eslint", "rx lint --extension-eslint --root ../raycast-brew --json"],
};

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ root: resolvedRoot, args, results }) {
  const root = /** @type {string} */ (resolvedRoot);
  const names = Object.keys(plugin.rules);
  const src = join(root, "src");
  const files = !isDirectory(src) ? [] : readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
    .filter((f) => SOURCE.test(f) && !NOT_SHIPPED_UI.test(relative(root, f).split(sep).join("/")))
    .sort();
  if (!files.length) {
    for (const name of names) results.na(name, "no source files under src/");
    return { data: { files: 0, eslint: null } };
  }

  if (args.flags["--extension-eslint"] !== true)
    throw new RxError("rx lint runs the extension's own eslint and @typescript-eslint/parser; pass --extension-eslint to allow it", { id: "tooling" });
  const { ESLint, parser } = loadFromExtension(root);
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    allowInlineConfig: false,
    overrideConfig: [{ ...plugin.configs.recommended, files: GLOBS, languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } } }],
  });
  // lintText, not lintFiles: with caching off, lintFiles deletes the extension's .eslintcache, which
  // is in the payload `rx gates` fingerprints.
  /** @type {import("eslint").ESLint.LintResult[]} */
  const reports = (await Promise.all(files.map((f) => eslint.lintText(readFileSync(f, "utf8"), { filePath: f })))).flat();

  /** @type {import("../verdict.mjs").Detail[]} */
  const unread = [];
  /** @type {Map<string, import("../verdict.mjs").Detail[]>} */
  const found = new Map(names.map((name) => [name, []]));
  for (const report of reports) {
    const file = relative(root, report.filePath).split(sep).join("/");
    for (const m of report.messages) {
      const detail = { file, line: m.line, text: m.message };
      if (m.fatal) unread.push(detail);
      else found.get(m.ruleId?.slice(PREFIX.length) ?? "")?.push(detail); // a note tied to no rule, such as an ignored file, is not a finding
    }
  }
  if (unread.length) {
    const n = new Set(unread.map((d) => d.file)).size;
    results.error("input", `${n} file${n === 1 ? "" : "s"} did not parse, so no rule read ${n === 1 ? "it" : "them"}`, unread);
  }
  for (const [name, sites] of found) {
    if (!sites.length) results.pass(name, `no findings in ${files.length} file${files.length === 1 ? "" : "s"}`);
    else results[LEVELS[name] === "warn" ? "warn" : "fail"](name, `${sites.length} finding${sites.length === 1 ? "" : "s"}`, sites);
  }
  return { data: { files: files.length, eslint: ESLint.version } };
}

/** @param {string} root @returns {{ ESLint: any, parser: any }} */
function loadFromExtension(root) {
  const require = createRequire(join(root, "package.json"));
  const load = (/** @type {string} */ name) => {
    try {
      return require(name);
    } catch (e) {
      throw new RxError(`cannot load ${name} from the extension (${/** @type {any} */ (e).code ?? "error"}); run \`npm ci\` there`, { id: "tooling" });
    }
  };
  const { ESLint } = load("eslint");
  if (Number.parseInt(ESLint.version, 10) < 9) throw new RxError(`the extension's eslint is ${ESLint.version}; rx lint needs 9 or newer`, { id: "tooling" });
  return { ESLint, parser: load("@typescript-eslint/parser") };
}
