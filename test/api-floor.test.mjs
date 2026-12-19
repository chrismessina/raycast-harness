// rx api-floor (plan 4.7, Q8): policy only from the preset; lockfile and manifest checked
// independently; publication only from rx stale's baseline; npm currency injected, never live.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { readAiConfig } from "../src/ai-config.mjs";
import { _setRegistry, featuresInUse, rangeLowerBound } from "../src/commands/api-floor.mjs";
import { compareSemver } from "../src/preset/applies.mjs";
import { rx, withTempDir } from "./helpers.mjs";
import { LOCK, makeExt, HOUSE_PRESET } from "./preflight-helpers.mjs";

/** @type {string | null} */
let latest = null;
_setRegistry(async () => latest);

const by = (/** @type {any} */ r) => Object.fromEntries(r.json.results.map((/** @type {any} */ x) => [x.id, x]));
/** @param {string} dir @param {string} resolved @param {string} range */
const ext = (dir, resolved, range, name = "ext") => makeExt(join(dir, name), { pkg: { dependencies: { "@raycast/api": range } }, files: { "package-lock.json": LOCK(resolved) } });
/** Write what rx stale would. @param {string} root @param {boolean} published */
function baseline(root, published) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  const dir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "rx/stale"], { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "baseline.json"), JSON.stringify({ name: "ext", baseline: published ? "abc" : null, publishedDir: published ? "/tmp/x" : null, published, at: "2026-10-30T00:00:00Z" }));
}

test("1.x existing: at the floor passes, below it fails; manifest lower bound compared independently", async () => {
  await withTempDir(async (dir) => {
    latest = "2.10.0";
    const ok = await rx(["api-floor", "--root", ext(dir, "1.104.25", "^1.104.25", "ok"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(ok.code, 0, ok.stdout);
    assert.equal(by(ok)["api-floor-lockfile"].verdict, "PASS");
    assert.equal(by(ok)["api-floor-manifest"].verdict, "PASS");
    assert.equal(by(ok)["api-floor-new"].verdict, "N/A");
    assert.match(by(ok)["api-floor-new"].message, /run rx stale first/);
    assert.equal(by(ok)["api-currency"].verdict, "WARN");
    assert.deepEqual(ok.json.data, { policy: "existing-1x", floor: "1.104.25", resolved: "1.104.25", range: "^1.104.25", latest: "2.10.0", publication: "unknown", features: [] });

    const below = await rx(["api-floor", "--root", ext(dir, "1.103.10", "^1.103.0", "below"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(below.code, 1);
    assert.equal(by(below)["api-floor-lockfile"].verdict, "FAIL");
    assert.equal(by(below)["api-floor-manifest"].verdict, "WARN");

    // Lockfile above the floor while the range still admits below it: WARN on the manifest only.
    const loose = await rx(["api-floor", "--root", ext(dir, "1.104.25", "^1.100.0", "loose"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(loose)["api-floor-lockfile"].verdict, "PASS");
    assert.equal(by(loose)["api-floor-manifest"].verdict, "WARN");
    assert.match(by(loose)["api-floor-manifest"].message, /admits 1\.100\.0/);
  });
});

test("2.x: floor 2.1.0; 2.0.6 fails; npm latest equal is PASS; unreachable npm is N/A while the floor checks still run", async () => {
  await withTempDir(async (dir) => {
    latest = "2.1.0";
    const ok = await rx(["api-floor", "--root", ext(dir, "2.1.0", "^2.1.0", "ok"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(ok)["api-floor-lockfile"].verdict, "PASS");
    assert.equal(by(ok)["api-currency"].verdict, "PASS");
    assert.equal(ok.json.data.policy, "2x");
    latest = null;
    const old = await rx(["api-floor", "--root", ext(dir, "2.0.6", "^2.0.0", "old"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(old.code, 1);
    assert.equal(by(old)["api-floor-lockfile"].verdict, "FAIL");
    assert.equal(by(old)["api-currency"].verdict, "N/A");
    assert.equal(by(old)["api-currency"].message, "npm unreachable");
    assert.equal(old.json.data.latest, null);
  });
});

test("publication from rx stale's baseline: new on 1.x FAILs api-floor-new; new on 2.x PASSes; existing is N/A; malformed baseline is unknown", async () => {
  await withTempDir(async (dir) => {
    latest = null;
    const newOld = ext(dir, "1.104.25", "^1.104.25", "new-old");
    baseline(newOld, false);
    let r = await rx(["api-floor", "--root", newOld, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 1);
    assert.equal(by(r)["api-floor-new"].verdict, "FAIL");
    assert.match(by(r)["api-floor-new"].message, /new extensions start on 2\.x/);
    assert.equal(by(r)["api-floor-lockfile"].verdict, "PASS", "the 1.x floor itself is met");
    assert.equal(r.json.data.publication, "new");

    const newNew = ext(dir, "2.1.0", "^2.1.0", "new-new");
    baseline(newNew, false);
    r = await rx(["api-floor", "--root", newNew, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 0);
    assert.equal(by(r)["api-floor-new"].verdict, "PASS");

    const existing = ext(dir, "1.104.25", "^1.104.25", "existing");
    baseline(existing, true);
    r = await rx(["api-floor", "--root", existing, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(r)["api-floor-new"].verdict, "N/A");
    assert.equal(by(r)["api-floor-new"].message, "published extension");
    assert.equal(r.json.data.publication, "existing");

    const broken = ext(dir, "1.104.25", "^1.104.25", "broken");
    baseline(broken, true);
    const file = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "rx/stale/baseline.json"], { cwd: broken, encoding: "utf8" }).trim();
    writeFileSync(file, JSON.stringify({ name: "ext" }));
    r = await rx(["api-floor", "--root", broken, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 0, "no ERROR for an unreadable baseline");
    assert.equal(r.json.data.publication, "unknown");
  });
});

test("errors: no lockfile, @raycast/api not resolved, a 3.x major, missing --preset, a preset without dependencies.api", async () => {
  await withTempDir(async (dir) => {
    latest = null;
    const noLock = makeExt(join(dir, "nolock"), { files: { "package-lock.json": null } });
    let r = await rx(["api-floor", "--root", noLock, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.results[0].id, "api-floor-lockfile");
    const unresolved = makeExt(join(dir, "unres"), { files: { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }) } });
    r = await rx(["api-floor", "--root", unresolved, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 2);
    assert.match(r.json.results[0].message, /not resolved/);
    r = await rx(["api-floor", "--root", ext(dir, "3.0.0", "^3.0.0", "three"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 2);
    assert.match(r.json.results[0].message, /major 3/);
    r = await rx(["api-floor", "--root", ext(dir, "2.1.0", "^2.1.0", "nopreset"), "--json"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.results[0].id, "args");
    const bare = join(dir, "bare.json");
    writeFileSync(bare, JSON.stringify({ schema: 1, owner: "x", rules: [] }));
    r = await rx(["api-floor", "--root", ext(dir, "2.1.0", "^2.1.0", "bare"), "--preset", bare, "--json"]);
    assert.equal(r.code, 2);
    assert.match(r.json.results[0].message, /no dependencies\.api/);
  });
});

test("manifest range lower bounds: comparator semantics, prerelease kept, exclusive bounds, hyphen ranges, unions; unknown forms WARN, never a fabricated bound", async () => {
  assert.equal(rangeLowerBound("^1.104.25"), "1.104.25");
  assert.equal(rangeLowerBound("~2.1.0"), "2.1.0");
  assert.equal(rangeLowerBound("2.1.0"), "2.1.0");
  assert.equal(rangeLowerBound("=2.1.0"), "2.1.0");
  assert.equal(rangeLowerBound(">=1.104.0 <2"), "1.104.0");
  assert.equal(rangeLowerBound(">=1.104.0 >=1.104.25 <2"), "1.104.25", "a comparator set takes its highest lower bound");
  assert.equal(rangeLowerBound(">1.104.24"), "1.104.25", "exclusive: the next patch");
  assert.equal(rangeLowerBound(">1.104.24-beta.1"), null, "exclusive above a prerelease is not representable");
  assert.equal(rangeLowerBound("^1.104.25-beta.1"), "1.104.25-beta.1", "prerelease identifiers are kept");
  assert.equal(rangeLowerBound("1.104.25 - 1.200.0"), "1.104.25");
  assert.equal(rangeLowerBound("1.x"), "1.0.0");
  assert.equal(rangeLowerBound("^2"), "2.0.0");
  assert.equal(rangeLowerBound("*"), "0.0.0");
  assert.equal(rangeLowerBound("<2"), "0.0.0", "an upper bound alone admits everything below");
  assert.equal(rangeLowerBound("^1.0.0 || ^2.0.0"), "1.0.0");
  assert.equal(rangeLowerBound("^1.104.25-beta.1 || ^2.1.0"), "1.104.25-beta.1");
  assert.equal(rangeLowerBound("file:../api"), null);
  assert.equal(rangeLowerBound("workspace:*"), null);
  assert.equal(rangeLowerBound(">x"), null);
  await withTempDir(async (dir) => {
    latest = null;
    const r = await rx(["api-floor", "--root", ext(dir, "2.1.0", "file:../api", "file"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(r)["api-floor-manifest"].verdict, "WARN");
    assert.match(by(r)["api-floor-manifest"].message, /not understood/);
    // A prerelease lower bound is below the release floor: WARN, where the old regex dropped the suffix and passed.
    const pre = await rx(["api-floor", "--root", ext(dir, "1.104.25", "^1.104.25-beta.1", "pre"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(pre)["api-floor-manifest"].verdict, "WARN");
    assert.match(by(pre)["api-floor-manifest"].message, /admits 1\.104\.25-beta\.1/);
    // An exclusive bound just below the floor admits the floor itself: PASS, where the old regex read 1.104.24.
    const excl = await rx(["api-floor", "--root", ext(dir, "1.104.25", ">1.104.24", "excl"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(excl)["api-floor-manifest"].verdict, "PASS", by(excl)["api-floor-manifest"].message);
  });
});

test("compareSemver orders prereleases below their release and by identifier", () => {
  const sorted = ["1.104.25", "1.104.25-rc.1", "1.104.25-beta.2", "1.104.25-beta.10", "1.104.24", "2.0.0-alpha"].sort(compareSemver);
  assert.deepEqual(sorted, ["1.104.24", "1.104.25-beta.2", "1.104.25-beta.10", "1.104.25-rc.1", "1.104.25", "2.0.0-alpha"]);
  assert.equal(compareSemver("1.0.0+build.1", "1.0.0"), 0);
});

test("api-floor is read-only: it leaves no .git/rx behind", async () => {
  await withTempDir(async (dir) => {
    latest = null;
    const root = ext(dir, "2.1.0", "^2.1.0", "ro");
    execFileSync("git", ["init", "-q"], { cwd: root });
    const r = await rx(["api-floor", "--root", root, "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!existsSync(join(root, ".git", "rx")), ".git/rx was created by a read-only run");
  });
});

test("api-currency: the major-version migration note appears only when npm latest is in another major", async () => {
  await withTempDir(async (dir) => {
    latest = "2.11.1";
    const same = await rx(["api-floor", "--root", ext(dir, "2.8.2", "^2.8.2", "same"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(same)["api-currency"].verdict, "WARN");
    assert.equal(by(same)["api-currency"].message, "2.8.2 is behind npm latest 2.11.1");
    const cross = await rx(["api-floor", "--root", ext(dir, "1.104.25", "^1.104.25", "cross"), "--preset", HOUSE_PRESET, "--json"]);
    assert.equal(by(cross)["api-currency"].verdict, "WARN");
    assert.equal(by(cross)["api-currency"].message, "1.104.25 is behind npm latest 2.11.1 (advisory: crossing a major is a migration, not a ship-time bump)");
  });
});

/**
 * An extension using version-gated features. @param {string} dir @param {string} name
 * @param {string} resolved @param {string} range @param {any} pkg @param {Record<string, string>} files
 */
const featureExt = (dir, name, resolved, range, pkg = {}, files = {}) =>
  makeExt(join(dir, name), { pkg: { dependencies: { "@raycast/api": range }, ...pkg }, files: { "package-lock.json": LOCK(resolved), ...files } });

test("api-floor-features: each version-gated feature in use is checked against the lockfile (FAIL) and the range (WARN)", async () => {
  await withTempDir(async (dir) => {
    latest = null;
    const run = async (/** @type {string} */ root) => by(await rx(["api-floor", "--root", root, "--preset", HOUSE_PRESET, "--json"]))["api-floor-features"];

    // No gated feature: N/A.
    assert.equal((await run(featureExt(dir, "none", "2.18.0", "^2.18.0", {}, { "src/a.tsx": 'import { showHUD, showToast } from "@raycast/api";\nawait showHUD("Copied");\nawait showToast({ title: "x", primaryAction: { title: "Retry", onAction } });\n' }))).verdict, "N/A");

    // widgets[] in the manifest, first in 2.16.0.
    const wOk = await run(featureExt(dir, "w-ok", "2.17.1", "^2.17.0", { widgets: [{ name: "w", title: "W", description: "d" }] }));
    assert.equal(wOk.verdict, "PASS", wOk.message);
    const wLow = await run(featureExt(dir, "w-low", "2.15.1", "^2.15.0", { widgets: [{ name: "w", title: "W", description: "d" }] }));
    assert.equal(wLow.verdict, "FAIL");
    assert.match(wLow.message, /widgets.*2\.16\.0/);

    // Source evidence never FAILs (a real use of a missing export already fails tsc against the
    // lockfile); only exact manifest evidence does. Without --extension-typescript the text scan
    // reads string text as code, and says so (the parsed form ignores it: next test).
    const text = await run(featureExt(dir, "text", "2.16.0", "^2.16.0", {}, { "src/t.tsx": 'const md = "Use Icon.WindowTopLeft";\n' }));
    assert.equal(text.verdict, "WARN", text.message);
    assert.match(text.message, /icons-2\.17 \(src\/t\.tsx:1 \(text scan\)\)/);
    // Another call's primaryAction across a comma or a line with no semicolon is not a HUD action.
    const near = await run(featureExt(dir, "near", "2.17.1", "^2.17.0", {}, { "src/n.tsx": 'await Promise.all([showHUD("Copied"), showToast({ title: "Done", primaryAction: action })]);\nshowHUD("a")\nshowToast({ title: "b", secondaryAction: other })\n' }));
    assert.equal(near.verdict, "N/A", near.message);
    // An interpolation inside a template literal is code: it still counts.
    const interp = await run(featureExt(dir, "interp", "2.18.0", "^2.18.0", {}, { "src/i.tsx": "const s = `${Icon.WindowTopLeft}`;\n" }));
    assert.equal(interp.verdict, "PASS", interp.message);

    // A 2.17 icon with a range that still admits 2.1.0: WARN on the range only.
    const icon = await run(featureExt(dir, "icon", "2.18.0", "^2.1.0", {}, { "src/b.tsx": "const i = Icon.WindowTopLeft;\n" }));
    assert.equal(icon.verdict, "WARN");
    assert.match(icon.message, /icons-2\.17.*2\.17\.0/);

    // showHUD with an action, first in 2.18.0, locked at 2.17.1: source evidence, so WARN (tsc
    // fails it too), naming the lockfile. Multi-line call with nested parentheses.
    const hud = await run(featureExt(dir, "hud", "2.17.1", "^2.17.0", {}, { "src/c.tsx": 'await showHUD(title("Copied"), {\n  primaryAction: { title: "Undo", onAction: () => undo() },\n});\n' }));
    assert.equal(hud.verdict, "WARN", hud.message);
    assert.match(hud.message, /2\.17\.1.*hud-actions.*2\.18\.0/);

    // ai.modelProvider, first in 2.5.0, locked at 2.4.1: FAIL.
    const ai = await run(featureExt(dir, "ai", "2.4.1", "^2.4.0", { ai: { modelProvider: "provider" } }));
    assert.equal(ai.verdict, "FAIL");
    assert.match(ai.message, /ai-model-provider.*2\.5\.0/);
  });
});

test("api-floor-features: an AI capability declared in ai.json / ai.yaml counts as a manifest feature, merged as ray build merges it", async () => {
  await withTempDir(async (dir) => {
    const run = async (/** @type {string} */ name, /** @type {Record<string, string>} */ files, pkg = {}, resolved = "2.3.0") =>
      by(await rx(["api-floor", "--root", featureExt(dir, name, resolved, `^${resolved}`, pkg, files), "--preset", HOUSE_PRESET, "--json"]))["api-floor-features"];
    const yaml = await run("y", { "ai.yaml": "instructions: |\n  mcp: not a key\nskills:\n  - name: a\n" });
    assert.equal(yaml.verdict, "FAIL", yaml.message);
    assert.match(yaml.message, /ai-skills \(ai\.yaml skills\) needs 2\.4\.0/);
    assert.doesNotMatch(yaml.message, /ai-mcp/);
    const json = await run("j", { "ai.json": JSON.stringify({ mcp: { command: "x" } }), "ai.yaml": "skills:\n  - name: a\n" });
    assert.match(json.message, /ai-mcp \(ai\.json mcp\) needs 2\.5\.0/);
    assert.doesNotMatch(json.message, /ai-skills/, "the first file found is the only one read");
    // Nested, null and empty values are not declarations; a null leaves package.json's value, an empty list replaces it.
    for (const [name, text] of [["nested", "instructions: x\nother:\n  skills: 1\n"], ["null", "skills: null\nmcp: ~ # none\nmodelProvider:\ninstructions: x\n"], ["empty", "skills: []\n"]]) {
      assert.equal((await run(name, { "ai.yml": text })).verdict, "N/A", name);
    }
    const kept = await run("kept", { "ai.yaml": "skills: null\n" }, { ai: { skills: [{ name: "a" }] } });
    assert.match(kept.message, /ai-skills \(package\.json ai\.skills\)/);
    assert.equal((await run("replaced", { "ai.yaml": "skills: []\n" }, { ai: { skills: [{ name: "a" }] } })).verdict, "N/A");
    // A form rx does not read is said, never passed over.
    for (const [file, text] of [["ai.yaml", "{skills: [{name: a}]}\n"], ["ai.yaml", "skills:\n  [\n    # none enabled\n  ]\n"], ["ai.yaml", "- skills\n"], ["ai.json5", "{skills: [{name: 'a'}]}"], ["ai.json", "{oops"]]) {
      const r = await run(`unread-${text.length}`, { [file]: text });
      assert.equal(r.verdict, "WARN", file);
      assert.match(r.message, new RegExp(`${file.replace(".", "\\.")}(?: skills)? not read`), file);
    }
    // An unread value may replace package.json's, so that one is not evidence either.
    for (const [name, text] of [["masked-key", "skills: &off []\n"], ["masked-file", "{skills: []}\n"]]) {
      const masked = await run(name, { "ai.yaml": text }, { ai: { skills: [{ name: "a" }] }, widgets: [{ name: "w", title: "W", description: "d" }] }, "2.16.0");
      assert.equal(masked.verdict, "WARN", masked.message);
      assert.doesNotMatch(masked.message, /ai-skills/);
      const low = await run(`${name}-low`, { "ai.yaml": text }, { ai: { skills: [{ name: "a" }] } });
      assert.equal(low.verdict, "WARN", low.message);
    }
  });
});

test("readAiConfig agrees with a YAML parser wherever it answers, and says when it does not", async () => {
  const { parse } = createRequire(import.meta.url)("yaml");
  const present = (/** @type {any} */ v) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length);
  const values = ["", " null", " ~ # none", " []", " [ ]  # none", ' ""', " ''", " {}", " [{name: a}]", " text", " |\n  mcp: x", " |-\n", " >-\n  text", " &off []", " !!seq []",
    "\n  - name: a", "\n- name: a", "\n-\n  name: a", "\n  -\n    name: a", "\n  # - name: a", "\n  # none\n  - name: b", "\n  [\n    # none enabled\n  ]", "\n  []", "\n  null", "\n  name: a", "\n  \"name\": a", "\n  text", "\n\n  - a"];
  /** @type {((s: string) => string)[]} */
  const shapes = [(s) => s, (s) => `---\n${s}`, (s) => `# c\n\n${s}\ninstructions: x\n`, (s) => `instructions: |\n  mcp: no\n  skills:\n${s}`, (s) => s.replace(/\n/g, "\r\n"), (s) => `\ufeff${s}`, (s) => s.replace(/^/gm, "  "), (s) => `- a\n${s}`, (s) => `a: 1\n${s}\n---\nb: 2\n`, (s) => `? x\n: y\n${s}`];
  await withTempDir(async (dir) => {
    let answered = 0;
    for (const key of ["skills", '"skills"', "skills "]) for (const v of values) for (const shape of shapes) {
      const text = shape(`${key}:${v}`);
      writeFileSync(join(dir, "ai.yaml"), text);
      const r = readAiConfig(dir);
      if (!r?.keys || r.unsure.includes("skills")) continue;
      answered++;
      /** @type {any} */
      let real;
      try { real = parse(text); } catch { continue; } // ray build refuses the file too
      assert.equal(present(r.keys.skills), present(real?.skills), JSON.stringify(text));
      assert.equal("skills" in r.keys, (real?.skills ?? null) !== null, JSON.stringify(text));
    }
    assert.ok(answered > 250, `answered only ${answered}`);
    for (const v of ["\n  - name: a", "\n-\n  name: a", "\n  name: a"]) {
      writeFileSync(join(dir, "ai.yaml"), `skills:${v}\n`);
      assert.equal(readAiConfig(dir)?.keys?.skills, true, v);
    }
  });
});

test("api-floor --extension-typescript parses the file as written, so a `//` in JSX text hides nothing", async () => {
  await withTempDir(async (dir) => {
    latest = null;
    const root = featureExt(dir, "url", "2.18.0", "^2.16.0", {}, { "src/u.tsx": 'const el = <Text>https://example.com</Text>; const icon = Icon.WindowTopLeft;\nconst md = "Widget.List";\n' });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), join(root, "node_modules", "typescript"));
    const r = by(await rx(["api-floor", "--root", root, "--preset", HOUSE_PRESET, "--extension-typescript", "--json"]))["api-floor-features"];
    assert.equal(r.verdict, "WARN", r.message);
    assert.match(r.message, /icons-2\.17 \(src\/u\.tsx:1\) needs 2\.17\.0/);
    assert.doesNotMatch(r.message, /widgets|text scan/);
  });
});

test("featuresInUse, parsed: strings, JSX text and regex literals are not code; real uses are found wherever they sit", () => {
  const ts = createRequire(import.meta.url)("typescript");
  const features = JSON.parse(readFileSync(new URL("../src/rules/api-features.json", import.meta.url), "utf8")).features;
  const ids = (/** @type {string} */ code) => featuresInUse({}, [{ rel: "src/a.tsx", code }], features, ts).map((u) => `${u.id}@${u.where}`);
  // Prose that names features: nothing.
  assert.deepEqual(ids('const md = "Use Icon.WindowTopLeft";\nconst el = <Detail markdown=\'Icon.WindowTopLeft and showHUD("x", { primaryAction: a })\' />;\nconst t = <Text>Widget.List and HUDAction</Text>;\nconst tpl = `Widget.List`;\n'), []);
  // Another call's action: nothing.
  assert.deepEqual(ids('await Promise.all([showHUD("Copied"), showToast({ title: "Done", primaryAction: action })]);\nshowHUD("a")\nshowToast({ title: "b", secondaryAction: other })\n'), []);
  // Round-2 lexer traps: a quote in a regex or JSX text, a ) in a regex, a backtick in a regex.
  assert.deepEqual(ids("const r = /'/; const icon = Icon.WindowTopLeft;\n"), ["icons-2.17@src/a.tsx:1"]);
  assert.deepEqual(ids("const el = <Text>don't</Text>; const icon = Icon.WindowTopLeft;\n"), ["icons-2.17@src/a.tsx:1"]);
  assert.deepEqual(ids("const r = /`/;\n\nshowHUD(/\\)/.source, { primaryAction: a });\n"), ["hud-actions@src/a.tsx:3"]);
  // Interpolations, shorthand properties, the type, and a namespaced call all count.
  assert.deepEqual(ids("const s = `${Widget.List}`;\n"), ["widgets@src/a.tsx:1"]);
  assert.deepEqual(ids("await raycast.showHUD(\"x\", { secondaryAction });\n"), ["hud-actions@src/a.tsx:1"]);
  assert.deepEqual(ids('import type { HUDAction } from "@raycast/api";\n'), ["hud-actions@src/a.tsx:1"]);
  // A file that does not parse falls back to the text scan, and says so.
  assert.deepEqual(ids("const = Icon.WindowTopLeft (\n"), ["icons-2.17@src/a.tsx:1 (text scan)"]);
});
