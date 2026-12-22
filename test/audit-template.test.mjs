// `rx audit template` (docs/commands.md §4.9): the entries file `rx audit record` needs, written
// as stubs from the same inputs record reads (receipt, stale rows, png run, applicability), so an
// agent fills in judgments instead of rebuilding ids and disposition keys by hand.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEntries } from "../src/audit/entries.mjs";
import { rx } from "./helpers.mjs";
import { PRESET, auditRecord, buildGated, byId, gates, stateDir, validPng, withGatedEnv } from "./gates-helpers.mjs";
import { commit } from "./upstream-fixtures.mjs";

/** `rx audit template`. @param {string} root @param {string} out */
const template = (root, out) => rx(["audit", "template", "--root", root, "--preset", PRESET, "--out", out, "--json"]);

/** Every file under a directory, relative, sorted (empty when it does not exist). @param {string} dir */
function listing(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort();
}

test("audit template: no receipt → ERROR audit-receipt, --out not written", async () => {
  await withGatedEnv(async (dir) => {
    const { root } = await buildGated(dir);
    const out = join(dir, "entries.json");
    const r = await template(root, out);
    assert.equal(r.code, 2, r.stdout);
    assert.deepEqual(r.json.results.map((/** @type {any} */ x) => [x.id, x.verdict]), [["audit-receipt", "ERROR"]]);
    assert.match(r.json.results[0].message, /run rx gates first/);
    assert.equal(r.json.data.written, false);
    assert.ok(!existsSync(out));
  });
});

test("audit template: one stub per required rule, stale/png disposition and external effect, keyed exactly as record matches; writes nothing under .git/rx", async () => {
  await withGatedEnv(async (dir) => {
    const src = 'import { List, getPreferenceValues } from "@raycast/api";\nimport { writeFileSync } from "node:fs";\nconst p = getPreferenceValues<Preferences>();\nexport function save() { writeFileSync("/tmp/x", "y"); fetch("https://example.com"); }\n';
    const { root, up, first } = await buildGated(dir, { published: true, src, files: { ".eslintrc.json": "{ \"extends\": \"@raycast\" }\n" } });
    // A newer screenshot (stale CHECK + png OLDER-SHOT) and a deleted published file (stale DELETED).
    await commit(root, { "metadata/good-1.png": validPng(2000, 1250, 9) }, "new shot");
    rmSync(join(root, ".eslintrc.json"));
    const gr = await gates(root);
    assert.equal(gr.code, 0, gr.stdout);
    const state = await stateDir(root);
    const before = listing(state);

    const out = join(dir, "entries file.json");
    const r = await template(root, out);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(byId(r)["audit-template"].verdict, "PASS");
    // The follow-up command names this root and survives a path with a space when pasted.
    const next = byId(r)["audit-template"].details.at(-1).text;
    assert.ok(next.includes(`--root '${root}'`) || next.includes(`--root ${root}`), next);
    assert.ok(next.includes(`--entries '${out}'`), next);
    assert.deepEqual(listing(state), before, "the template writes nothing under .git/rx");
    assert.ok(!existsSync(join(state, "audit.json")));

    const stubs = JSON.parse(readFileSync(out, "utf8"));
    assert.ok(Array.isArray(stubs));
    const rules = stubs.filter((/** @type {any} */ s) => "id" in s);
    const disps = stubs.filter((/** @type {any} */ s) => "disposition" in s);
    const verifs = stubs.filter((/** @type {any} */ s) => "verification" in s);
    assert.equal(rules.length + disps.length + verifs.length, stubs.length);
    for (const s of rules) assert.deepEqual(Object.keys(s), ["id", "scope", "result", "evidence"]);
    for (const s of rules) assert.deepEqual([s.scope, s.result, s.evidence], ["", "", ""]);
    assert.ok(rules.some((/** @type {any} */ s) => s.id === "export-actions"), "writesFiles makes export-actions applicable");
    assert.ok(rules.some((/** @type {any} */ s) => s.id === "greptile/no-silent-failure"));
    assert.deepEqual(r.json.data.applicable, rules.map((/** @type {any} */ s) => s.id));

    const baseline = String(up?.sha);
    const key = (/** @type {any} */ d) => `${d.path} ${d.localHash} ${d.baseline}`;
    const byPath = Object.fromEntries(disps.map((/** @type {any} */ d) => [key(d), d]));
    assert.ok(byPath[`.eslintrc.json absent ${baseline}`], JSON.stringify(disps));
    const receipt = JSON.parse(readFileSync(join(state, "receipt.json"), "utf8"));
    for (const f of receipt.data.stale.files.filter((/** @type {any} */ f) => f.class === "CHECK")) assert.ok(byPath[`${f.path} ${f.localHash} ${baseline}`], `${f.path} CHECK`);
    assert.ok(disps.some((/** @type {any} */ d) => d.path === "metadata/good-1.png" && d.baseline === first && /^sha256:/.test(d.localHash)), "png OLDER-SHOT keyed on sha256 and its provenance commit");
    for (const d of disps) assert.deepEqual([Object.keys(d), d.disposition, d.reason], [["path", "localHash", "baseline", "disposition", "reason"], "", ""]);
    assert.deepEqual(verifs, [{ verification: "writes-files", result: "", evidence: "" }, { verification: "web-requests", result: "", evidence: "" }]);

    // record refuses the untouched template: every empty judgment is named.
    const untouched = await auditRecord(root, out);
    assert.equal(untouched.code, 2, untouched.stdout);
    assert.equal(untouched.json.results[0].id, "input");
    assert.match(untouched.json.results[0].message, /is malformed/);
    assert.ok(!existsSync(join(state, "audit.json")));

    // Filled in without touching a key, it covers everything record requires.
    const filled = stubs.map((/** @type {any} */ s) => {
      if ("id" in s) return { ...s, scope: "src/**", result: "pass", evidence: "read the diff" };
      if ("verification" in s) return { ...s, result: "pass", evidence: "ran it" };
      return { ...s, disposition: s.localHash === "absent" ? "remove-published" : "keep-local", reason: "newer locally" };
    });
    writeFileSync(out, JSON.stringify(filled));
    const ok = await auditRecord(root, out);
    assert.equal(ok.code, 0, ok.stdout);
    assert.equal(byId(ok)["audit-coverage"].verdict, "PASS");
    assert.equal(byId(ok)["audit-dispositions"].verdict, "PASS");
    assert.equal(byId(ok)["audit-verification"].verdict, "PASS");
    assert.deepEqual(ok.json.data.blocking, []);
  });
});

test("audit template: --out inside the extension root or the git directory, or an existing file, is ERROR input and nothing is written", async () => {
  await withGatedEnv(async (dir) => {
    const { root } = await buildGated(dir);
    await gates(root);
    const inside = join(root, "entries.json");
    const r = await template(root, inside);
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.json.results[0].id, "input");
    assert.match(r.json.results[0].message, /is inside the extension root/);
    assert.ok(!existsSync(inside));

    const state = await stateDir(root);
    const inGit = join(state, "template.json");
    const g = await template(root, inGit);
    assert.equal(g.code, 2, g.stdout);
    assert.equal(g.json.results[0].id, "input");
    assert.match(g.json.results[0].message, /inside the git directory/);
    assert.ok(!existsSync(inGit));

    // A filled-in entries file is never overwritten by a fresh template.
    const existing = join(dir, "kept.json");
    writeFileSync(existing, "[]");
    const e = await template(root, existing);
    assert.equal(e.code, 2, e.stdout);
    assert.match(e.json.results[0].message, /already exists/);
    assert.equal(readFileSync(existing, "utf8"), "[]");

    // A missing parent directory is ERROR input too, not a stack.
    const missingParent = await template(root, join(dir, "nope", "entries.json"));
    assert.equal(missingParent.code, 2, missingParent.stdout);
    assert.equal(missingParent.json.results[0].id, "input");
  });
});

test("entries parser: an untouched template (empty result, disposition, reason, scope, evidence) is malformed", () => {
  assert.throws(() => parseEntries([{ id: "kit", scope: "", result: "", evidence: "" }]), /entry needs a non-empty "result"/);
  assert.throws(() => parseEntries([{ path: "p", localHash: "h", baseline: "b", disposition: "", reason: "" }]), /disposition needs a non-empty "disposition"/);
  assert.throws(() => parseEntries([{ verification: "calls-ai", result: "", evidence: "" }]), /verification needs a non-empty "result"/);
  assert.throws(() => parseEntries([{ id: "kit", scope: " ", result: "pass", evidence: "x" }]), /non-empty "scope"/, "whitespace is empty");
});
