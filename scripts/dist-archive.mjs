#!/usr/bin/env node
// The one builder output a release lets cross into a privileged job: a library's compiled `dist/`,
// as data. Node built-ins only, so the privileged job runs it without `npm ci`.
//
//   node dist-archive.mjs pack <distDir> <out.tar>     the unprivileged build job
//   node dist-archive.mjs unpack <in.tar> <distDir>    the privileged upload job, into a fresh checkout
//
// The archive is plain (uncompressed) ustar holding regular files only, with paths relative to
// `dist/`. Only this parser ever reads it, so no other tar reader's recovery behavior matters.
// `unpack` validates the whole archive before writing anything, and fails (never skips) unless
// every header has a valid checksum, typeflag `0`, an empty linkname and an octal size, names a
// path with no empty, `.` or `..` segment, no leading `/` and no backslash, and appears once; and
// unless everything after the end marker is zeros. A truncated header or body fails too. It
// refuses a destination that exists, creates directories without following a symlink (any
// component that exists as one is refused), and writes each file with O_CREAT|O_EXCL|O_NOFOLLOW,
// mode 0644.

import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCK = 512;
const MAX_SIZE = 0o77777777777; // 11 octal digits
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** @param {string} msg @returns {never} */
const fail = (msg) => { throw new Error(msg); };

/** Why `path` may not name a file under dist/, or null. @param {string} path */
export function pathProblem(path) {
  if (path.includes("\\")) return "has a backslash";
  if (path.startsWith("/")) return "has a leading /";
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) return "has an empty, . or .. segment";
  return null;
}

/** Write `value` as `width - 1` octal digits and a NUL. @param {Buffer} b @param {number} at @param {number} width @param {number} value */
function octal(b, at, width, value) {
  b.write(value.toString(8).padStart(width - 1, "0") + "\0", at, width, "latin1");
}

/** A ustar header for a regular file. @param {string} path @param {number} size */
function header(path, size) {
  const b = Buffer.alloc(BLOCK);
  const bytes = Buffer.from(path, "utf8");
  let name = bytes;
  let prefix = Buffer.alloc(0);
  if (bytes.length > 100) {
    // Split at a `/` so the name is at most 100 bytes and the prefix at most 155.
    let cut = -1;
    for (let i = bytes.length - 101; i < bytes.length; i++) if (i >= 0 && i <= 155 && bytes[i] === 0x2f) { cut = i; break; }
    if (cut === -1) fail(`${path}: too long for a ustar header`);
    prefix = bytes.subarray(0, cut);
    name = bytes.subarray(cut + 1);
  }
  name.copy(b, 0);
  octal(b, 100, 8, 0o644);
  octal(b, 108, 8, 0);
  octal(b, 116, 8, 0);
  octal(b, 124, 12, size);
  octal(b, 136, 12, 0);
  b[156] = 0x30; // typeflag "0": a regular file
  b.write("ustar\0" + "00", 257, 8, "latin1");
  prefix.copy(b, 345);
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
  return b;
}

/**
 * The archive of every regular file under `distDir`, sorted by path. A symlink or any other
 * non-regular, non-directory entry is refused, never skipped.
 * @param {string} distDir @returns {Buffer}
 */
export function pack(distDir) {
  if (!lstatSync(distDir).isDirectory()) fail(`${distDir} is not a directory`);
  /** @type {string[]} */
  const files = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const name of readdirSync(join(distDir, rel))) {
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(distDir, path));
      if (st.isDirectory()) walk(path);
      else if (st.isFile()) files.push(path);
      else fail(`${path}: not a regular file or directory; dist/ may hold only files`);
    }
  };
  walk("");
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  /** @type {Buffer[]} */
  const parts = [];
  for (const path of files) {
    const problem = pathProblem(path);
    if (problem) fail(`${path}: ${problem}`);
    const body = readFileSync(join(distDir, path));
    if (body.length > MAX_SIZE) fail(`${path}: too large for a ustar header`);
    parts.push(header(path, body.length), body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}

/** A NUL-terminated header field as text. @param {Buffer} h @param {number} at @param {number} width */
function field(h, at, width) {
  const raw = h.subarray(at, at + width);
  const nul = raw.indexOf(0);
  return nul === -1 ? raw : raw.subarray(0, nul);
}

/** An octal number field: digits, then only NULs or spaces. @param {Buffer} h @param {number} at @param {number} width */
function readOctal(h, at, width) {
  const text = h.subarray(at, at + width).toString("latin1");
  const m = /^([0-7]+)[\0 ]*$/.exec(text);
  return m ? parseInt(m[1], 8) : null;
}

/**
 * Every file in a `pack` archive, validated in full before anything is returned.
 * @param {Buffer} tar @returns {{ path: string, body: Buffer }[]}
 */
export function parse(tar) {
  /** @type {{ path: string, body: Buffer }[]} */
  const files = [];
  const seen = new Set();
  let at = 0;
  for (;;) {
    if (at + BLOCK > tar.length) fail(`a truncated header at byte ${at}, or no end marker`);
    const h = tar.subarray(at, at + BLOCK);
    if (h.every((x) => x === 0)) break;
    const where = `the header at byte ${at}`;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (readOctal(h, 148, 8) !== sum) fail(`${where}: a bad checksum`);
    if (h[156] !== 0x30) fail(`${where}: typeflag ${JSON.stringify(String.fromCharCode(h[156]))}, not "0" (a regular file)`);
    if (h.subarray(157, 257).some((x) => x !== 0)) fail(`${where}: a non-empty linkname`);
    if (h[124] & 0x80) fail(`${where}: a base-256 size`);
    const size = readOctal(h, 124, 12);
    if (size === null) fail(`${where}: a size that is not octal`);
    let path;
    try {
      const name = utf8.decode(field(h, 0, 100));
      const prefix = utf8.decode(field(h, 345, 155));
      path = prefix ? `${prefix}/${name}` : name;
    } catch {
      fail(`${where}: a path that is not UTF-8`);
    }
    const problem = pathProblem(path);
    if (problem) fail(`${where}: ${JSON.stringify(path)} ${problem}`);
    if (seen.has(path)) fail(`${where}: ${JSON.stringify(path)} appears twice`);
    seen.add(path);
    const start = at + BLOCK;
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (start + padded > tar.length) fail(`${where}: ${JSON.stringify(path)}'s body is truncated`);
    files.push({ path, body: Buffer.from(tar.subarray(start, start + size)) });
    at = start + padded;
  }
  if (at + 2 * BLOCK > tar.length) fail(`a truncated end marker at byte ${at}`);
  if (tar.subarray(at).some((x) => x !== 0)) fail(`bytes after the end marker at byte ${at} are not all zeros`);
  return files;
}

/**
 * Write one file under `distDir` (which must exist): each directory component is created or must
 * already be a real directory, never a symlink; the file is created exclusively, mode 0644.
 * @param {string} distDir @param {string} path @param {Buffer} body
 */
export function writeEntry(distDir, path, body) {
  const segments = path.split("/");
  let dir = distDir;
  for (const s of segments.slice(0, -1)) {
    dir = join(dir, s);
    let st = null;
    try { st = lstatSync(dir); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") throw e; }
    if (st?.isSymbolicLink()) fail(`${path}: ${dir} is a symlink`);
    if (st && !st.isDirectory()) fail(`${path}: ${dir} exists and is not a directory`);
    if (!st) mkdirSync(dir, { mode: 0o755 });
  }
  const fd = openSync(join(distDir, path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    fchmodSync(fd, 0o644);
    let done = 0;
    while (done < body.length) done += writeSync(fd, body, done, body.length - done);
  } finally {
    closeSync(fd);
  }
}

/**
 * Unpack `tar` into `distDir`, which must not exist yet (its parent must be a real directory).
 * @param {Buffer} tar @param {string} distDir @returns {number} the number of files written
 */
export function unpack(tar, distDir) {
  const files = parse(tar);
  if (!lstatSync(dirname(distDir)).isDirectory()) fail(`${dirname(distDir)} is not a directory`);
  let exists = true;
  try { lstatSync(distDir); } catch (e) { if (/** @type {any} */ (e).code === "ENOENT") exists = false; else throw e; }
  if (exists) fail(`${distDir} already exists; unpack only into a fresh checkout`);
  // mkdir never follows a symlink at its last component, so one made since the check is EEXIST.
  mkdirSync(distDir, { mode: 0o755 });
  for (const { path, body } of files) writeEntry(distDir, path, body);
  return files.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [cmd, from, to] = process.argv.slice(2);
    if (!from || !to || (cmd !== "pack" && cmd !== "unpack")) fail("usage: node dist-archive.mjs pack <distDir> <out.tar> | unpack <in.tar> <distDir>");
    if (cmd === "pack") {
      const tar = pack(from);
      writeFileSync(to, tar, { flag: "wx", mode: 0o644 });
      console.log(`dist-archive: packed ${from} into ${to} (${tar.length} bytes)`);
    } else {
      const n = unpack(readFileSync(from), to);
      console.log(`dist-archive: unpacked ${n} files into ${to}`);
    }
  } catch (e) {
    console.error(`dist-archive: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
