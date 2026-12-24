// .github/workflows: every file parses as YAML, and no privileged job runs third-party code
// (docs/plans/2026-12-07-release-job-split.md). A job is privileged when it may write anything or
// request an OIDC token; a job that declares no permissions is treated as privileged, since it
// gets the repository's default token.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const DIR = join(fileURLToPath(import.meta.url), "..", "..", ".github", "workflows");
const FILES = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).sort();

/** @param {string} f */
const load = (f) => parse(readFileSync(join(DIR, f), "utf8"), { uniqueKeys: true, strict: true });

/** @param {unknown} p */
function privileged(p) {
  if (p === undefined || p === null) return true;
  if (typeof p === "string") return p !== "read-all";
  return Object.entries(/** @type {Record<string, string>} */ (p)).some(([k, v]) => v === "write" || (k === "id-token" && v !== "none"));
}

/**
 * Every way a privileged job could run third-party code or interpolate an expression into shell.
 * @param {any} wf a parsed workflow @returns {string[]}
 */
function policyProblems(wf) {
  /** @type {string[]} */
  const problems = [];
  for (const [id, job] of Object.entries(wf.jobs ?? {})) {
    if (!privileged(job.permissions ?? wf.permissions)) continue;
    if (job.uses) { problems.push(`${id}: a privileged job calls a reusable workflow`); continue; }
    for (const [i, step] of (job.steps ?? []).entries()) {
      const at = `${id} step ${i + 1}${step.name ? ` (${step.name})` : ""}`;
      if (typeof step.run === "string") {
        if (step.run.includes("${{")) problems.push(`${at}: \${{ }} inside run`);
        // One logical line per command: backslash continuations joined.
        for (const line of step.run.replace(/\\\n/g, " ").split("\n")) {
          for (const m of line.matchAll(/\bnpm\s+(ci|test|t|run|run-script|install-test|it|publish|install|i|add|update|up|rebuild|exec|x)\b/g)) {
            const cmd = m[1];
            if (["ci", "test", "t", "run", "run-script", "install-test", "it", "exec", "x", "rebuild"].includes(cmd)) problems.push(`${at}: npm ${cmd}`);
            else if (!/--ignore-scripts\b/.test(line)) problems.push(`${at}: npm ${cmd} without --ignore-scripts`);
          }
          if (/\bnpx\b/.test(line)) problems.push(`${at}: npx`);
        }
      }
      if (typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")) {
        if (step.with?.cache !== undefined) problems.push(`${at}: setup-node with cache`);
        if (step.with?.["package-manager-cache"] !== false) problems.push(`${at}: setup-node without package-manager-cache: false`);
      }
    }
  }
  return problems;
}

test("every workflow parses as YAML, with jobs", () => {
  assert.ok(FILES.length >= 3, FILES.join(", "));
  for (const f of FILES) {
    const wf = load(f);
    assert.equal(typeof wf.jobs, "object", f);
  }
});

test("policy: no privileged job runs npm ci, npm test, npm run, an npm publish or install without --ignore-scripts, a cached setup-node, or ${{ }} inside run", () => {
  for (const f of FILES) assert.deepEqual(policyProblems(load(f)), [], f);
});

test("policy: each rule catches its violation, and a job with no declared permissions counts as privileged", () => {
  const job = (/** @type {object[]} */ steps, /** @type {Record<string, string>} */ permissions = { "id-token": "write" }) => ({ jobs: { j: { permissions, steps } } });
  const node = { uses: "actions/setup-node@v5", with: { "package-manager-cache": false } };
  assert.deepEqual(policyProblems(job([node, { run: "npm install -g --ignore-scripts npm@11.19.1" }, { run: "npm publish --ignore-scripts \\\n  --provenance" }])), []);
  assert.deepEqual(policyProblems(job([{ run: "npm ci" }])), ["j step 1: npm ci"]);
  assert.deepEqual(policyProblems(job([{ run: "npm test" }])), ["j step 1: npm test"]);
  assert.deepEqual(policyProblems(job([{ run: "echo; npm run build" }])), ["j step 1: npm run"]);
  assert.deepEqual(policyProblems(job([{ run: "npm publish --provenance" }])), ["j step 1: npm publish without --ignore-scripts"]);
  assert.deepEqual(policyProblems(job([{ run: "npm install -g npm@11" }])), ["j step 1: npm install without --ignore-scripts"]);
  assert.deepEqual(policyProblems(job([{ uses: "actions/setup-node@v5", with: { cache: "npm" } }])), ["j step 1: setup-node with cache", "j step 1: setup-node without package-manager-cache: false"]);
  assert.deepEqual(policyProblems(job([{ uses: "actions/setup-node@v5" }])), ["j step 1: setup-node without package-manager-cache: false"]);
  assert.deepEqual(policyProblems(job([{ run: 'echo "${{ needs.a.outputs.phase }}"' }])), ["j step 1: ${{ }} inside run"]);
  assert.deepEqual(policyProblems(job([{ run: "npm ci" }], { contents: "write" })), ["j step 1: npm ci"]);
  assert.deepEqual(policyProblems({ jobs: { j: { steps: [{ run: "npm ci" }] } } }), ["j step 1: npm ci"], "no permissions anywhere: the default token");
  assert.deepEqual(policyProblems({ permissions: { contents: "read" }, jobs: { j: { steps: [{ run: "npm ci" }] } } }), [], "a read-only job may run npm ci");
});

test("the release workflows split as designed: one unprivileged job runs npm ci; the finish job's condition is verbatim", () => {
  const rx = load("release.yml");
  assert.deepEqual(Object.keys(rx.jobs), ["check", "commit", "upload", "finish"]);
  // A recovery run's finish writes notes from npm's (possibly older) commit without the parser, so
  // the unprivileged check job verifies that commit's section reads the same both ways first.
  const notesCheck = rx.jobs.check.steps.filter((/** @type {any} */ s) => typeof s.run === "string" && s.run.includes("--check-notes"));
  assert.equal(notesCheck.length, 1);
  assert.equal(notesCheck[0].if, "steps.plan.outputs.phase == 'finish'");
  assert.ok(!rx.jobs.finish.steps.some((/** @type {any} */ s) => typeof s.uses === "string" && s.uses.startsWith("actions/download-artifact@")), "finish takes no artifact");
  assert.deepEqual(rx.permissions, {});
  assert.deepEqual(rx.jobs.check.permissions, { contents: "read" });
  assert.deepEqual(rx.jobs.commit.permissions, { contents: "write", actions: "write" });
  assert.deepEqual(rx.jobs.upload.permissions, { contents: "read", "id-token": "write" });
  assert.deepEqual(rx.jobs.finish.permissions, { contents: "write" });
  assert.equal(rx.jobs.finish.if, "${{ !cancelled() && needs.check.result == 'success' && (needs.upload.result == 'success' || (needs.upload.result == 'skipped' && needs.check.outputs.phase == 'finish')) }}"); // us-english-ok
  const lib = load("npm-library-release.yml");
  assert.deepEqual(Object.keys(lib.jobs), ["test", "release"]);
  assert.deepEqual(lib.jobs.test.permissions, { contents: "read" });
  assert.deepEqual(lib.jobs.release.permissions, { contents: "write", actions: "write" });
  // Only the tests need the caller's runner: a library that needs macOS must not wait for a Mac to be tagged.
  assert.equal(lib.jobs.test["runs-on"], "${{ inputs.runs-on }}");
  assert.equal(lib.jobs.release["runs-on"], "ubuntu-latest");
  /** @type {Record<string, number>} */
  const harnessCheckouts = {};
  for (const [f, wf] of [["release.yml", rx], ["npm-library-release.yml", lib]]) {
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        if (typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")) assert.equal(step.with?.["persist-credentials"], false, `${f} ${id}: checkout keeps no credentials`);
        if (typeof step.uses === "string" && step.uses.startsWith("actions/checkout@") && step.with?.path === ".rx-release") {
          assert.equal(step.with.repository, "${{ job.workflow_repository }}", `${f} ${id}`);
          assert.equal(step.with.ref, "${{ job.workflow_sha }}", `${f} ${id}`);
          harnessCheckouts[`${f} ${id}`] = (harnessCheckouts[`${f} ${id}`] ?? 0) + 1;
        }
      }
    }
  }
  // Without this, the assertions above would pass if the harness checkouts disappeared.
  assert.deepEqual(harnessCheckouts, { "npm-library-release.yml test": 1, "npm-library-release.yml release": 1 });
});

test("every action is pinned to a full commit SHA: a tag can be moved to other code, a SHA cannot", () => {
  const unpinned = [];
  for (const f of FILES) {
    for (const [name, j] of Object.entries(load(f).jobs ?? {})) {
      const steps = /** @type {{ uses?: string }[]} */ (/** @type {any} */ (j).steps ?? []);
      steps.forEach((s, i) => {
        if (s.uses && !s.uses.startsWith("./") && !/@[0-9a-f]{40}$/.test(s.uses)) unpinned.push(`${f} ${name} step ${i + 1}: ${s.uses}`);
      });
    }
  }
  assert.deepEqual(unpinned, []);
});
