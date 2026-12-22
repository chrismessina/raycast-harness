// `shellWord` (src/util.mjs): one argument of a command rx prints for someone to paste. Each case
// is parsed back by the shells people paste into, so the test holds whatever quoting it picks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellWord } from "../src/util.mjs";

const WORDS = ["/a/b-c_1.2", "/Users/a b/ext", "claude.ai Fathom", "it's", "", "-n", "~/x", "=ls", "$HOME", "`id`", "$(id)", "a*b", "[x]", "a;b", "a&b", "a|b", "a\"b", "a\\b", "a!b", "#a", "{a,b}", "é ü", "a\nb", "a\tb's", "a\u2028b"];

for (const shell of ["/bin/bash", "/bin/zsh"]) {
  test(`shellWord: ${shell} reads every word back exactly, on one printed line`, { skip: !existsSync(shell) }, () => {
    const flags = shell.endsWith("zsh") ? ["-f", "-c"] : ["--norc", "-c"];
    const command = `printf '%s\\0' ${WORDS.map(shellWord).join(" ")}`;
    assert.doesNotMatch(command, /[\n\r\u2028\u2029]/);
    assert.deepEqual(execFileSync(shell, [...flags, command], { encoding: "utf8" }).split("\0").slice(0, -1), WORDS);
  });
}

test("shellWord: a plain path is left bare", () => {
  assert.equal(shellWord("/Users/a/raycast-otty"), "/Users/a/raycast-otty");
});

// Every command rx prints is pasted into a shell, so each value in it goes through shellWord.
// `esc` and a bare `${path}` leave a space unquoted. This covers the command families below, each
// argument up to the end of the command; it is a tripwire, not a parser.
const COMMAND = /(?:\b(?:chmod|chflags|xattr|ssh-key add|git -C|git checkout|git rm)\b[^`$)]*|\brx [a-zW -]*(?:allow|--[a-z]+)[ =])\$\{/;
const unquoted = (/** @type {string} */ line) => COMMAND.test(line.replace(/\$\{shellWord\([\w.]+\)\}/g, "W").replace(/\$\{\w+ \? "[^"]*" : "[^"]*"\}/g, ""));
test("src: no printed command interpolates a value without shellWord", () => {
  for (const bad of ["run chmod 700 ${dir}", "rx mcp allow ${esc(name)} --root", "(xattr -d ${shellWord(name)} ${esc(file)})", "rx audit record --root ${shellWord(root)} --preset ${shellWord(p)} --entries ${out}"]) assert.ok(unquoted(bad), bad);
  assert.ok(!unquoted("(chmod -N ${shellWord(file)}) or edit ${esc(file)} by hand"), "prose after the command is not part of it");
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const hits = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".mjs")).flatMap((f) =>
    readFileSync(join(src, f), "utf8").split("\n").flatMap((line, i) => (unquoted(line) ? [`${f}:${i + 1}`] : [])));
  assert.deepEqual(hits, []);
});
