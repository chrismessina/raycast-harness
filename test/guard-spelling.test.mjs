// The guard's reading of the word `publish`, checked against real shells (docs/commands.md §4.9).
//
// A seeded generator spells the word many ways (quotes, escapes, `$'…'`, `$"…"`, braces,
// substitutions, eval), bash and zsh say which spellings come out as the word, and every one of
// those must be a mention. One direction only: the guard may also refuse a spelling that never
// becomes the word. The only command these lines can run is `echo`, a shell function here, with
// PATH pointing nowhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mentionsPublish } from "../src/audit/publish-command.mjs";

const VERB = "publish";

/** A small seeded generator (mulberry32), so a failure reproduces. @param {number} seed */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {() => number} rnd */
function spellings(rnd) {
  const int = (/** @type {number} */ n) => Math.floor(rnd() * n);
  /** @template T @param {T[]} xs @returns {T} */
  const pick = (xs) => xs[int(xs.length)];
  const hex = (/** @type {string} */ c) => c.charCodeAt(0).toString(16);
  const escaped = (/** @type {string} */ s) => [...s].map((c) => pick([c, c, `\\x${hex(c)}`, `\\${c.charCodeAt(0).toString(8)}`, `\\u00${hex(c)}`])).join("");
  /** @type {((s: string) => string)[]} */
  const forms = [
    (s) => s, (s) => `'${s}'`, (s) => `"${s}"`, (s) => `$'${escaped(s)}'`, (s) => `$"${s}"`,
    (s) => `${s}""`, (s) => `$""${s}`, (s) => `\\${s}`, (s) => `\\\n${s}`,
    (s) => `{${s},x}`, (s) => `{x,${s}}`, (s) => `{${s},}`, (s) => `{x,{y,${s}}}`, (s) => `{"}",${s}}`, (s) => `{x},${s}}`,
    (s) => (s.length === 1 ? `{${s}..${s}}` : s),
  ];
  const word = () => {
    const cuts = [0, ...Array.from({ length: int(3) }, () => 1 + int(VERB.length - 1)), VERB.length].sort((a, b) => a - b);
    return cuts.slice(1).map((c, i) => VERB.slice(cuts[i], c)).filter(Boolean).map((s) => pick(forms)(s)).join("");
  };
  const tick = (/** @type {string} */ s) => s.replace(/[\\$`]/g, "\\$&");
  /** @type {((c: string) => string)[]} */
  const nests = [
    (c) => `echo "$(${c})"`, (c) => `echo $(${c})`, (c) => `echo \`${tick(c)}\``, (c) => `echo "\`${tick(c)}\`"`,
    (c) => `eval '${c.replace(/'/g, "'\\''")}'`, (c) => `eval "${c.replace(/["\\$`]/g, "\\$&")}"`,
    (c) => `echo "$(echo '"') $(${c})"`, (c) => `echo # don't\n${c}`,
  ];
  const structured = () => {
    let c = `echo ${word()}`;
    for (let n = int(3); n > 0; n--) c = pick(nests)(c);
    return c;
  };
  const pieces = ["p", "pub", "lish", "ublish", VERB, VERB, "x", " ", "'", '"', "\\", "$'", '$"', "\\x70", "\\160", "\\u0070", "\\0", "\n", "#", "{", "}", ",", "..", '"$(echo ', "$(echo ", ")", "`", "`echo "];
  const loose = () => `echo ${Array.from({ length: 2 + int(7) }, () => pick(pieces)).join("")}`;
  return { structured, loose };
}

/**
 * The commands for which the shell prints the verb as a word. `echo` pads every argument, so a word
 * assembled from a substitution's output (out of the guard's model) never comes out whole. Some
 * malformed lines make bash 3.2 quit; the run then resumes after the one that did.
 * @param {string} shell @param {string[]} commands
 */
function printed(shell, commands) {
  const sq = (/** @type {string} */ s) => `'${s.replace(/'/g, "'\\''")}'`;
  const setup = ["PATH=/nonexistent", "echo() { printf ' %s ' \"$@\"; }", "t() { eval \"$1\"; printf '\\036'; }"];
  /** @type {string[]} */
  const real = [];
  let quits = 0;
  for (let from = 0; from < commands.length; quits++) {
    const rest = commands.slice(from);
    const r = spawnSync(shell, shell === "zsh" ? ["-f"] : ["--norc", "--noprofile"], { input: [...setup, ...rest.map((c) => `t ${sq(c)}`)].join("\n"), encoding: "utf8", maxBuffer: 1 << 26, stdio: ["pipe", "pipe", "ignore"] });
    const outputs = r.stdout.split("\x1e").slice(0, -1);
    real.push(...rest.filter((_, i) => i < outputs.length && outputs[i].split(/\s+/).includes(VERB)));
    from += outputs.length + 1;
  }
  assert.ok(quits < 50, `${shell} quit ${quits} times`);
  return real;
}

for (const shell of ["bash", "zsh"]) {
  const missing = spawnSync(shell, ["-c", ":"]).error ? `${shell} is not installed` : false;
  test(`guard: every generated spelling that ${shell} prints as the word is a mention`, { skip: missing }, () => {
    const { structured, loose } = spellings(random(20261219));
    const commands = [...Array.from({ length: 2500 }, structured), ...Array.from({ length: 2500 }, loose)];
    const real = printed(shell, commands);
    assert.ok(real.length > 800, `only ${real.length} commands printed the word`);
    const missed = real.filter((c) => !mentionsPublish(c));
    assert.equal(missed.length, 0, `${missed.length} of ${real.length} missed, shortest first:\n${missed.sort((a, b) => a.length - b.length).slice(0, 12).map((c) => JSON.stringify(c)).join("\n")}`);
  });
}

test("guard: named spellings that block, each from a review round", () => {
  for (const c of ["npm run {pub,pre}lish", "npm run {x,{y,pub}}lish", "npm run p{u..u}blish", "npm run {x},pub}lish", "bash -c 'npm run {pub,pre}lish'", 'npm run $"publish"', 'out="$(npm run p$""ublish)"', 'out="`npm run p\\$""ublish`"', 'out=`npm run p\\$""ublish`', "bash -c \"npm run \\$'\\x70ublish'\""]) {
    assert.ok(mentionsPublish(c), c);
  }
});

test("guard: text that only contains the letters passes, also beside quoting and braces", () => {
  for (const c of ["git log --format=$'%h\\t%s' --grep=published", "cp dist/commands/{publish,lint}/index.js /tmp/", "grep 'a$' 'published'", "echo {a..z}publish", "touch {pub,pre}lished"]) {
    assert.ok(!mentionsPublish(c), c);
  }
});

test("guard: a compact JSON body and deeply nested braces are read promptly", () => {
  const start = Date.now();
  const body = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ a: i, b: "published" })));
  assert.ok(!mentionsPublish(`curl -d '${body}' https://example.com`));
  assert.ok(mentionsPublish(`echo ${"{x,".repeat(3000)}publish${"}".repeat(3000)}`));
  assert.ok(!mentionsPublish(`echo ${"{x,".repeat(3000)}`));
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});
