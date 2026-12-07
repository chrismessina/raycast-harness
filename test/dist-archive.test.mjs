// scripts/dist-archive.mjs: the only builder output a library release lets into its privileged
// upload job. Each rejection is tested with an archive built by hand here, not by `pack`, so the
// parser is checked against bytes it did not write.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { pack, parse, unpack, writeEntry } from "../scripts/dist-archive.mjs";

const REPO = join(fileURLToPath(import.meta.url), "..", "..");
const SCRIPT = join(REPO, "scripts", "dist-archive.mjs");

/**
 * One hand-built ustar header. `size` is written as octal unless `sizeField` (raw bytes) is given;
 * `checksum` overrides the computed one.
 * @param {{ name: string, prefix?: string, size?: number, typeflag?: string, linkname?: string, sizeField?: Buffer, checksum?: number }} o
 */
function hdr({ name, prefix = "", size = 0, typeflag = "0", linkname = "", sizeField, checksum }) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, "utf8");
  b.write("0000644\0", 100, "latin1");
  b.write("0000000\0", 108, "latin1");
  b.write("0000000\0", 116, "latin1");
  if (sizeField) sizeField.copy(b, 124);
  else b.write(size.toString(8).padStart(11, "0") + "\0", 124, "latin1");
  b.write("00000000000\0", 136, "latin1");
  b.write(typeflag, 156, "latin1");
  b.write(linkname, 157, 100, "utf8");
  b.write("ustar\0" + "00", 257, "latin1");
  b.write(prefix, 345, 155, "utf8");
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (const x of b) sum += x;
  b.write((checksum ?? sum).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return b;
}

/** A file entry: header, body, padding. @param {string} name @param {string} body @param {object} [o] */
const entry = (name, body, o = {}) => {
  const bytes = Buffer.from(body);
  return Buffer.concat([hdr({ name, size: bytes.length, ...o }), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
};
const END = Buffer.alloc(1024);
/** @param {...Buffer} parts */
const tar = (...parts) => Buffer.concat([...parts, END]);

/** @template T @param {(dir: string) => T} fn @returns {T} */
function inTemp(fn) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rx-dist-")));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Unpacking `archive` fails with `pattern`, and writes nothing. @param {Buffer} archive @param {RegExp} pattern */
function rejects(archive, pattern) {
  inTemp((dir) => {
    assert.throws(() => unpack(archive, join(dir, "dist")), pattern);
    assert.equal(existsSync(join(dir, "dist")), false, "nothing is written when any header is rejected");
  });
}

test("a hand-built archive unpacks: nested paths, a ustar prefix, a 512-byte and an empty body", () => {
  const long = `${"d".repeat(120)}/${"f".repeat(90)}.js`;
  const archive = tar(entry("index.js", "export {};\n"), entry("lib/a.js", "a".repeat(512)), entry("empty.d.ts", ""), entry(`${"f".repeat(90)}.js`, "long\n", { prefix: "d".repeat(120) }));
  inTemp((dir) => {
    assert.equal(unpack(archive, join(dir, "dist")), 4);
    assert.equal(readFileSync(join(dir, "dist", "index.js"), "utf8"), "export {};\n");
    assert.equal(readFileSync(join(dir, "dist", "lib", "a.js"), "utf8"), "a".repeat(512));
    assert.equal(readFileSync(join(dir, "dist", "empty.d.ts"), "utf8"), "");
    assert.equal(readFileSync(join(dir, "dist", long), "utf8"), "long\n");
    assert.equal(statSync(join(dir, "dist", "index.js")).mode & 0o777, 0o644);
  });
});

test("a bad checksum is refused", () => {
  rejects(tar(entry("a.js", "x", { checksum: 1 })), /a bad checksum/);
});

test("a non-empty linkname is refused, even on a regular-file typeflag", () => {
  rejects(tar(entry("a.js", "x", { linkname: "/etc/passwd" })), /a non-empty linkname/);
});

test("a symlink, a hard link, a directory, a pax header, a GNU long name and an old-style \\0 typeflag are refused, never skipped", () => {
  rejects(tar(hdr({ name: "a.js", typeflag: "2", linkname: "/etc/passwd" })), /typeflag "2"/);
  rejects(tar(hdr({ name: "a.js", typeflag: "1", linkname: "b.js" })), /typeflag "1"/);
  rejects(tar(hdr({ name: "lib/", typeflag: "5" })), /typeflag "5"/);
  rejects(tar(entry("PaxHeader", "30 path=../../outside.js\n", { typeflag: "x" }), entry("a.js", "x")), /typeflag "x"/);
  rejects(tar(entry("././@LongLink", "../x\0", { typeflag: "L" }), entry("a.js", "x")), /typeflag "L"/);
  rejects(tar(entry("a.js", "x", { typeflag: "\0" })), /typeflag "\\u0000"/);
});

test("a base-256 size, and a size that is not octal, are refused", () => {
  const b256 = Buffer.alloc(12);
  b256[0] = 0x80;
  b256[11] = 1;
  rejects(tar(hdr({ name: "a.js", sizeField: b256 }), Buffer.alloc(512)), /a base-256 size/);
  rejects(tar(hdr({ name: "a.js", sizeField: Buffer.from("0000000001x\0") }), Buffer.alloc(512)), /not octal/);
  rejects(tar(hdr({ name: "a.js", sizeField: Buffer.from("00000000009\0") }), Buffer.alloc(512)), /not octal/);
  rejects(tar(hdr({ name: "a.js", sizeField: Buffer.alloc(12) }), Buffer.alloc(512)), /not octal/);
});

test("a path with .., a leading /, a backslash, a . segment or an empty segment is refused; so is one through the prefix", () => {
  rejects(tar(entry("../outside.js", "x")), /has an empty, \. or \.\. segment/);
  rejects(tar(entry("lib/../../outside.js", "x")), /\.\. segment/);
  rejects(tar(entry("/etc/cron.d/x", "x")), /has a leading \//);
  rejects(tar(entry("lib\\..\\x.js", "x")), /has a backslash/);
  rejects(tar(entry("./a.js", "x")), /\. or \.\. segment/);
  rejects(tar(entry("lib//a.js", "x")), /empty, \. or \.\. segment/);
  rejects(tar(entry("lib/", "x")), /empty, \. or \.\. segment/);
  rejects(tar(entry("", "x")), /empty, \. or \.\. segment/);
  rejects(tar(entry("a.js", "x", { prefix: ".." })), /\.\. segment/);
  rejects(tar(entry("a.js", "x", { prefix: "/etc" })), /leading \//);
});

test("a path that appears twice is refused, before either copy is written", () => {
  rejects(tar(entry("a.js", "first"), entry("a.js", "second")), /"a\.js" appears twice/);
  rejects(tar(entry("x.js", "x", { prefix: "lib" }), entry("lib/x.js", "y")), /"lib\/x\.js" appears twice/);
});

test("anything but zeros after the end marker is refused; so is a missing or short end marker", () => {
  rejects(Buffer.concat([tar(entry("a.js", "x")), Buffer.from("trailing")]), /after the end marker .* not all zeros/);
  const smuggled = Buffer.concat([tar(entry("a.js", "x")), entry("b.js", "hidden")]);
  rejects(smuggled, /not all zeros/);
  rejects(entry("a.js", "x"), /no end marker/);
  rejects(Buffer.concat([entry("a.js", "x"), Buffer.alloc(512)]), /a truncated end marker/);
});

test("a truncated header or body is refused", () => {
  rejects(Buffer.concat([entry("a.js", "x"), hdr({ name: "b.js", size: 3 }).subarray(0, 300)]), /a truncated header/);
  rejects(Buffer.concat([hdr({ name: "a.js", size: 1000 }), Buffer.alloc(512)]), /"a\.js"'s body is truncated/);
  rejects(Buffer.concat([hdr({ name: "a.js", size: 1000 }), Buffer.alloc(1000)]), /body is truncated/);
});

test("a destination that exists is refused, a symlink included; nothing is written through it", () => {
  const archive = tar(entry("a.js", "x"));
  inTemp((dir) => {
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "dist"));
    assert.throws(() => unpack(archive, join(dir, "dist")), /already exists/);
    assert.deepEqual(readdirSync(join(dir, "elsewhere")), []);
    rmSync(join(dir, "dist"));
    symlinkSync(join(dir, "nowhere"), join(dir, "dist"));
    assert.throws(() => unpack(archive, join(dir, "dist")), /already exists/, "a dangling symlink too");
    rmSync(join(dir, "dist"));
    mkdirSync(join(dir, "dist"));
    assert.throws(() => unpack(archive, join(dir, "dist")), /already exists/);
  });
});

test("writeEntry: a pre-existing symlink as a directory component or as the file itself is refused, never followed", () => {
  inTemp((dir) => {
    const dist = join(dir, "dist");
    mkdirSync(dist);
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dist, "lib"));
    assert.throws(() => writeEntry(dist, "lib/a.js", Buffer.from("x")), /is a symlink/);
    symlinkSync(join(dir, "elsewhere", "target.js"), join(dist, "a.js"));
    assert.throws(() => writeEntry(dist, "a.js", Buffer.from("x")), /EEXIST/);
    assert.deepEqual(readdirSync(join(dir, "elsewhere")), [], "nothing was written through either link");
    writeFileSync(join(dist, "file"), "");
    assert.throws(() => writeEntry(dist, "file/a.js", Buffer.from("x")), /exists and is not a directory/);
  });
});

test("a file and a directory of the same name fail on the filesystem, loudly", () => {
  inTemp((dir) => {
    assert.throws(() => unpack(tar(entry("a", "x"), entry("a/b.js", "y")), join(dir, "dist")), /exists and is not a directory/);
    rmSync(join(dir, "dist"), { recursive: true });
    assert.throws(() => unpack(tar(entry("a/b.js", "y"), entry("a", "x")), join(dir, "dist")), /EEXIST/);
  });
});

test("pack refuses a symlink in dist/ rather than skipping it", () => {
  inTemp((dir) => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "a.js"), "x");
    symlinkSync("/etc/passwd", join(dir, "dist", "b.js"));
    assert.throws(() => pack(join(dir, "dist")), /b\.js: not a regular file or directory/);
  });
});

/** Every file under `dir`, relative, sorted. @param {string} dir @returns {string[]} */
function filesUnder(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (lstatSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

test("round trip of a real library's compiled dist/ (yaml's, from node_modules) through the CLI matches byte for byte", () => {
  const source = join(REPO, "node_modules", "yaml", "dist");
  const files = filesUnder(source);
  assert.ok(files.length > 20 && files.some((f) => f.includes("/")), "a nested, real dist/");
  inTemp((dir) => {
    const archive = join(dir, "dist.tar");
    let r = spawnSync(process.execPath, [SCRIPT, "pack", source, archive], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    r = spawnSync(process.execPath, [SCRIPT, "pack", source, archive], { encoding: "utf8" });
    assert.equal(r.status, 1, "pack never overwrites an archive");
    assert.deepEqual(parse(readFileSync(archive)).map((f) => f.path).sort(), files);
    mkdirSync(join(dir, "checkout"));
    r = spawnSync(process.execPath, [SCRIPT, "unpack", archive, join(dir, "checkout", "dist")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`unpacked ${files.length} files`));
    assert.deepEqual(filesUnder(join(dir, "checkout", "dist")), files);
    for (const f of files) {
      assert.ok(readFileSync(join(source, f)).equals(readFileSync(join(dir, "checkout", "dist", f))), f);
      assert.equal(statSync(join(dir, "checkout", "dist", f)).mode & 0o777, 0o644, f);
    }
    r = spawnSync(process.execPath, [SCRIPT, "unpack", archive, join(dir, "checkout", "dist")], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /already exists/);
  });
});
