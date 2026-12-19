import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rx, withConfig } from "./helpers.mjs";
import { fleetPath, readFleet } from "../src/status/fleet.mjs";

// `rx status` (docs/commands.md § rx status), end to end through the CLI.

/** @param {string} dir @param {string[]} names */
function folders(dir, ...names) {
  return names.map((n) => { mkdirSync(join(dir, n), { recursive: true }); return join(realpathSync(dir), n); });
}

// ---- --setup -----------------------------------------------------------------------------------

test("status --setup: two adds and a remove write fleet.json and print it", async () => {
  await withConfig(async (dir) => {
    const [a, b, c] = folders(dir, "a", "b", "c");
    const first = await rx(["status", "--setup", "--add", a, "--add", "b", "--add", `${a}/`, "--json"], { cwd: realpathSync(dir) });
    assert.equal(first.code, 0, first.stdout);
    assert.deepEqual(readFleet(), { parents: [a, b] });
    assert.deepEqual(first.json.data, { path: fleetPath(), parents: [a, b] });
    assert.equal(first.json.results[0].message, `saved ${fleetPath()}: 2 folder(s)`);
    assert.deepEqual(first.json.results[0].details.map((/** @type {any} */ d) => d.text), [a, b]);
    // The same directory holds the attestation key, which refuses group or other access.
    assert.equal(statSync(dirname(fleetPath())).mode & 0o777, 0o700);

    rmSync(a, { recursive: true });
    const second = await rx(["status", "--setup", "--add", c, "--remove", a, "--json"]);
    assert.equal(second.code, 0, second.stdout);
    assert.deepEqual(readFleet(), { parents: [b, c] });
  });
});

test("status --setup: a symlink to a folder already listed adds nothing; removing an unlisted folder is WARN", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    symlinkSync(a, join(dir, "link"));
    await rx(["status", "--setup", "--add", a]);
    const r = await rx(["status", "--setup", "--add", join(dir, "link"), "--remove", join(dir, "nope"), "--json"]);
    assert.equal(r.json.results[0].verdict, "WARN");
    assert.match(r.json.results[0].message, /not in the list: .*nope/);
    assert.deepEqual(readFleet(), { parents: [a] });
  });
});

test("status --setup: a malformed fleet.json is ERROR input and is left as it was", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    mkdirSync(dirname(fleetPath()), { recursive: true, mode: 0o700 });
    for (const bad of ["{", "[]", '{"parents":"x"}', '{"parents":[1]}', '{"parents":["relative"]}']) {
      writeFileSync(fleetPath(), bad);
      const r = await rx(["status", "--setup", "--add", a, "--json"]);
      assert.equal(r.code, 2, bad);
      assert.equal(r.json.results[0].id, "input", r.stdout);
      assert.ok(r.json.results[0].message.includes(fleetPath()));
      assert.equal(readFileSync(fleetPath(), "utf8"), bad);
    }
  });
});

test("status: flags that do not go together, or a folder that is not one, are ERROR args and write nothing", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    writeFileSync(join(dir, "file"), "");
    for (const argv of [["--add", a], ["--remove", a], ["--setup"], ["--setup", "--add", a, "--ext", "x"], ["--setup", "--add", a, "--remove", a], ["--setup", "--add", join(dir, "file")], ["--setup", "--add", join(dir, "missing")]]) {
      const r = await rx(["status", ...argv, "--json"]);
      assert.equal(r.code, 2, argv.join(" "));
      assert.equal(r.json.results[0].id, "args", `${argv.join(" ")}: ${r.stdout}`);
    }
    assert.equal(existsSync(fleetPath()), false);
  });
});
