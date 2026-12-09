// Complete writes for `rx mcp`'s two writers (the list file and project files). `writeSync` may
// write fewer bytes than asked (a full disk, a signal); a writer that ignores its count can rename
// a truncated file into place. `writeAll` loops until every byte is written and treats a write
// that makes no progress as an error.

import { writeSync } from "node:fs";

/** @type {(fd: number, buf: Buffer, offset: number, length: number) => number} */
let write = (fd, buf, offset, length) => writeSync(fd, buf, offset, length);

/** Test seam: a short-writing `writeSync`. @param {typeof write | null} f */
export function _setWriteSyncForTests(f) {
  write = f ?? ((fd, buf, offset, length) => writeSync(fd, buf, offset, length));
}

/**
 * Write every byte of `data` to `fd`, or throw.
 * @param {number} fd
 * @param {string | Buffer} data a string is written as UTF-8
 */
export function writeAll(fd, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = write(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error(`short write: ${off} of ${buf.length} bytes written, then no progress`);
    off += n;
  }
}
