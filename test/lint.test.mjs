import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, rx } from "./helpers.mjs";

// `rx lint` (docs/commands.md § rx lint), end to end. The fixture extension borrows this repo's
// eslint, and a stub parser that hands JSX to espree stands in for @typescript-eslint/parser.

/** @param {Record<string, string>} files @param {{ eslint?: boolean, parser?: boolean }} [opts] */
function extension(files, { eslint = true, parser = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rx-lint-"));
  cpSync(join(REPO, "test", "fixtures", "extensions", "clean"), dir, { recursive: true });
  rmSync(join(dir, "src"), { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const mods = join(dir, "node_modules");
  mkdirSync(join(mods, "@typescript-eslint", "parser"), { recursive: true });
  if (eslint) symlinkSync(join(REPO, "node_modules", "eslint"), join(mods, "eslint"));
  if (parser) {
    writeFileSync(join(mods, "@typescript-eslint", "parser", "package.json"), '{"name":"@typescript-eslint/parser","version":"0.0.0","main":"index.js"}');
    writeFileSync(join(mods, "@typescript-eslint", "parser", "index.js"),
      `const espree = require(${JSON.stringify(join(REPO, "node_modules", "espree"))});\n` +
      "exports.parseForESLint = (code, o) => ({ ast: espree.parse(code, { ...o, ecmaVersion: 2024, sourceType: 'module', ecmaFeatures: { jsx: true }, loc: true, range: true, tokens: true, comment: true }) });\n");
  }
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const CLEAN = 'export default () => <List isLoading><List.EmptyView title="Search" /></List>;\n';

test("rx lint: a clean extension passes every rule", async () => {
  const { dir, done } = extension({ "src/a.tsx": CLEAN });
  try {
    const r = await rx(["lint", "--extension-eslint", "--root", dir, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([...new Set(r.json.results.map((x) => x.verdict))], ["PASS"]);
    assert.equal(r.json.data.files, 1);
  } finally { done(); }
});

test("rx lint: an advisory rule is a WARN with file and line, and a defect rule is a FAIL", async () => {
  const { dir, done } = extension({
    "src/a.tsx": "export default () => <List isLoading>{rows}</List>;\n",
    "src/lib/b.ts": '\nshowToast({ style: Toast.Style.Failure, title: "Failed" });\n',
  });
  try {
    const r = await rx(["lint", "--extension-eslint", "--root", dir, "--json"]);
    assert.equal(r.code, 1);
    const by = Object.fromEntries(r.json.results.map((x) => [x.id, x]));
    assert.equal(by["list-needs-empty-view"].verdict, "WARN");
    assert.deepEqual([by["list-needs-empty-view"].details[0].file, by["list-needs-empty-view"].details[0].line], ["src/a.tsx", 1]);
    assert.equal(by["copy-error-pairing"].verdict, "FAIL");
    assert.deepEqual([by["copy-error-pairing"].details[0].file, by["copy-error-pairing"].details[0].line], ["src/lib/b.ts", 2]);
    assert.equal(by["toast-copy-length"].verdict, "PASS");
  } finally { done(); }
});

test("rx lint: the extension's own eslint-disable comments and config do not hide or add findings", async () => {
  const { dir, done } = extension({
    "src/a.tsx": "/* eslint-disable */\nexport default () => <List isLoading>{rows}</List>;\n",
    "eslint.config.mjs": 'throw new Error("must not be loaded");\n',
  });
  try {
    const r = await rx(["lint", "--extension-eslint", "--root", dir, "--json"]);
    assert.equal(r.json.results.find((x) => x.id === "list-needs-empty-view").verdict, "WARN", JSON.stringify(r.json.results));
  } finally { done(); }
});

test("rx lint: a warning ESLint attaches to no rule is not a parse failure (Codex round 1)", async () => {
  const { dir, done } = extension({ "src/a.tsx": CLEAN, "src/node_modules/x/b.js": "export const b = 1;\n" });
  try {
    const r = await rx(["lint", "--extension-eslint", "--root", dir, "--json"]);
    assert.equal(r.code, 0, JSON.stringify(r.json.results));
    assert.equal(r.json.results.find((x) => x.id === "input"), undefined);
  } finally { done(); }
});

test("rx lint: without --extension-eslint it loads nothing from the extension and is ERROR tooling", async () => {
  const { dir, done } = extension({ "src/a.tsx": CLEAN });
  try {
    const r = await rx(["lint", "--root", dir, "--json"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.results.length, 1);
    assert.equal(r.json.results[0].id, "tooling");
    assert.match(r.json.results[0].message, /--extension-eslint/);
  } finally { done(); }
});

test("rx lint: tests are not linted; no source at all is N/A", async () => {
  const { dir, done } = extension({ "src/a.test.tsx": "<List isLoading />;\n", "src/__mocks__/x.ts": "<List isLoading />;\n" });
  try {
    const r = await rx(["lint", "--extension-eslint", "--root", dir, "--json"]);
    assert.equal(r.code, 0);
    assert.deepEqual([...new Set(r.json.results.map((x) => x.verdict))], ["N/A"]);
  } finally { done(); }
});

test("rx lint: a file that does not parse, and a missing eslint or parser, are ERROR, never a pass", async () => {
  const broken = extension({ "src/a.tsx": "export default () => <List>;\n" });
  const noEslint = extension({ "src/a.tsx": CLEAN }, { eslint: false });
  const noParser = extension({ "src/a.tsx": CLEAN }, { parser: false });
  try {
    const [a, b, c] = await Promise.all([broken, noEslint, noParser].map((e) => rx(["lint", "--extension-eslint", "--root", e.dir, "--json"])));
    assert.deepEqual([a.code, b.code, c.code], [2, 2, 2]);
    assert.match(a.json.results[0].message, /1 file did not parse/);
    assert.match(b.json.results[0].message, /npm ci/);
    assert.match(c.json.results[0].message, /@typescript-eslint\/parser/);
  } finally { broken.done(); noEslint.done(); noParser.done(); }
});
