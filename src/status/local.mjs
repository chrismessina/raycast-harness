// Local facts for `rx status` (docs/commands.md § rx status, "Checkouts"): the extensions in the
// configured folders and what each one's files and git say. Reads only.

import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PLACEHOLDER, parseChangelog } from "../changelog/parse.mjs";
import { RxError } from "../errors.mjs";
import { git as anyGit, topLevel } from "../git.mjs";
import { RECORD_DIR, readRecord } from "../post-merge/record.mjs";
import { PUBLICATION_FILE, readPublication } from "../publication.mjs";
import { ifPresent, repoStatePathReadOnly } from "../state.mjs";
import { realOr } from "./fleet.mjs";

/**
 * @typedef {{
 *   slug: string, path: string, description: string | null, changelogTop: { title: string, date: string | null, bullets: string[], body: string } | null, changelogUnread: boolean,
 *   handoff: boolean, handoffLine: string | null, branch: string | null, lastCommit: { subject: string, at: string } | null, changed: number | null, dirty: boolean, ahead: boolean, lastActivityAt: string | null, activityUnread: boolean, publicationPr: number | null, records: Set<number>,
 * }} Checkout
 *   `handoffLine`: HANDOFF.md's first line, its heading marks dropped. `branch` is null when detached or
 *   outside git. `changed`: how many entries `git status` lists for the
 *   extension's directory; null when it was not read. `changelogUnread`: it has a CHANGELOG.md that could
 *   not be read.
 *   `activityUnread`: git refused, or there is no git, so when it was last worked on is unknown.
 */

/** How many checkouts are read at once (each is a few short git calls). */
const AT_ONCE = 8;

/** git in the C locale, without the optional index refresh, so a read never writes. @param {string[]} args @param {string} cwd */
const git = (args, cwd) => anyGit(args, { cwd, allowFail: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });

/** Local work in progress. @param {Checkout} c */
export const isWorking = (c) => c.dirty || c.ahead || c.changelogTop?.date === PLACEHOLDER;

/**
 * Every extension directly inside `parents`, plus the cwd's. `errors` names what could not be read.
 * @param {{ parents: string[], cwd: string }} o
 * @returns {Promise<{ checkouts: Checkout[], errors: string[] }>}
 */
export async function discover({ parents, cwd }) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Map<string, any>} real path → package.json */
  const found = new Map();
  const consider = (/** @type {string} */ dir) => {
    const file = join(dir, "package.json");
    const path = realOr(dir);
    if (found.has(path)) return;
    try {
      const text = ifPresent(() => readFileSync(file, "utf8"));
      if (text === null) return;
      const pkg = JSON.parse(text);
      if (!Array.isArray(pkg?.commands)) return; // not an extension
      if (typeof pkg.name !== "string" || !pkg.name.trim()) throw new Error('it has no "name"');
      found.set(path, pkg);
    } catch (e) {
      errors.push(`cannot read ${file}: ${messageOf(e)}`);
    }
  };
  for (const parent of parents) {
    try {
      const names = readdirSync(parent).filter((n) => !n.startsWith(".") && n !== "node_modules").sort();
      for (const child of names.map((n) => join(parent, n))) {
        try {
          if (statSync(child, { throwIfNoEntry: false })?.isDirectory()) consider(child);
        } catch (e) {
          errors.push(`cannot read ${child}: ${messageOf(e)}`);
        }
      }
    } catch (e) {
      errors.push(`cannot list ${parent}: ${messageOf(e)}`);
    }
  }
  // The extension the cwd is in: the nearest one at or above it. A package.json that cannot be read
  // ends the walk, since it may be the one.
  const before = errors.length;
  for (let dir = cwd; ; dir = dirname(dir)) {
    consider(dir);
    if (found.has(realOr(dir)) || errors.length > before || dir === dirname(dir)) break;
  }

  const queue = [...found];
  /** @type {Checkout[]} */
  const checkouts = [];
  while (queue.length) checkouts.push(...(await Promise.all(queue.splice(0, AT_ONCE).map(([path, pkg]) => readCheckout(path, pkg, errors)))));
  return { checkouts, errors: [...new Set(errors)] };
}

/** @param {string} path @param {any} pkg @param {string[]} errors @returns {Promise<Checkout>} */
async function readCheckout(path, pkg, errors) {
  /** @type {Checkout} */
  const c = { slug: pkg.name, path, description: typeof pkg.description === "string" && pkg.description.trim() ? pkg.description : null, changelogTop: null, changelogUnread: false, handoff: false, handoffLine: null, branch: null, lastCommit: null, changed: null, dirty: false, ahead: false, lastActivityAt: null, activityUnread: false, publicationPr: null, records: new Set() };
  /** One fact's failure is reported and leaves the others. @param {() => void | Promise<void>} read */
  const attempt = async (read) => {
    try {
      await read();
      return true;
    } catch (e) {
      errors.push(`${path}: ${messageOf(e)}`);
      return false;
    }
  };
  c.changelogUnread = !(await attempt(() => {
    const file = join(path, "CHANGELOG.md");
    const top = parseChangelog(ifPresent(() => readFileSync(file, "utf8")) ?? "").entries[0];
    if (top) c.changelogTop = { title: top.title, date: top.date, bullets: top.bullets.map((b) => b.replace(/^\s*[-*]\s+/, "").trim()), body: top.body };
  }));
  await attempt(() => {
    c.handoff = lstatSync(join(path, "HANDOFF.md"), { throwIfNoEntry: false }) !== undefined;
    if (!c.handoff) return;
    const first = (ifPresent(() => readFileSync(join(path, "HANDOFF.md"), "utf8")) ?? "").split("\n").map((l) => l.replace(/^\s*#+\s*/, "").trim()).find(Boolean);
    c.handoffLine = first ?? null;
  });
  const inside = await git(["rev-parse", "--is-inside-work-tree"], path);
  if (inside.code !== 0) {
    // Not under git yet is a plain fact; any other refusal (dubious ownership) means git was not read.
    c.activityUnread = true;
    if (!/^fatal: not a git repository/m.test(inside.stderr)) errors.push(`${path}: ${inside.stderr.trim().split("\n")[0]}`);
    return c;
  }
  c.activityUnread = !(await attempt(async () => {
    const [head, ...fields] = (await read(["status", "--porcelain", "--branch", "-z", "--untracked-files=all", "--", "."], path)).split("\0").filter(Boolean);
    const { paths: changed, entries } = porcelainPaths(fields);
    c.changed = entries;
    c.dirty = entries > 0;
    c.branch = branchOf(head);
    c.ahead = (await hasUpstream(head, path)) && Number(await read(["rev-list", "--count", "@{upstream}..HEAD", "--", "."], path)) > 0;
    const [time, subject] = head.startsWith("## No commits yet on ") ? [] : (await read(["-c", "log.showSignature=false", "log", "-1", "--format=%ct%x00%s", "--", "."], path)).replace(/\n$/, "").split("\0");
    const committed = time ? Number(time) * 1000 : 0;
    if (committed) c.lastCommit = { subject: subject ?? "", at: new Date(committed).toISOString() };
    const top = await topLevel(path);
    const newest = Math.max(committed, ...changed.map((p) => changedAt(top, p)));
    if (newest) c.lastActivityAt = new Date(newest).toISOString();
  }));
  await attempt(async () => {
    const rec = readPublication(await repoStatePathReadOnly(path, PUBLICATION_FILE));
    if (rec?.repo === "raycast/extensions") c.publicationPr = rec.pr;
  });
  await attempt(async () => {
    const dir = await repoStatePathReadOnly(path, RECORD_DIR);
    for (const name of ifPresent(() => readdirSync(dir)) ?? []) {
      const n = Number(/^([1-9]\d*)\.json$/.exec(name)?.[1]);
      // A record that cannot be read is not a complete cleanup: the PR stays on the board.
      if (n) await attempt(async () => { if (await readRecord(path, n)) c.records.add(n); });
    }
  });
  return c;
}

/** A git read that must succeed. @param {string[]} args @param {string} cwd */
async function read(args, cwd) {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new RxError(`git ${args.find((a) => /^[a-z-]+$/.test(a) && !a.startsWith("-"))} failed: ${r.stderr.trim().split("\n")[0]}`, { id: "git" });
  return r.stdout;
}

/**
 * Is there an upstream ref to count against? None configured, or one deleted since, is a plain no;
 * one git cannot look up throws. `head` is the `## …` line of `git status --branch`.
 * @param {string} head @param {string} cwd
 */
async function hasUpstream(head, cwd) {
  if (!head.includes("...")) return false; // a ref name cannot contain ".."
  if (!head.endsWith(" [gone]")) return true;
  const ref = await read(["for-each-ref", "--format=%(upstream)", await read(["symbolic-ref", "HEAD"], cwd)], cwd);
  const found = await git(["show-ref", "--exists", ref], cwd); // 2: it does not exist
  if (found.code !== 2) throw new RxError(`cannot read ${ref}: ${found.stderr.trim().split("\n")[0]}`, { id: "git" });
  return false;
}

/** When a changed path last changed: its own time, a link's included; for one that is gone, its nearest folder's, which the removal updated. @param {string} top @param {string} path */
function changedAt(top, path) {
  for (let at = join(top, path); ; at = dirname(at)) {
    const s = lstatSync(at, { throwIfNoEntry: false });
    if (s) return s.mtimeMs;
    if (at === top || at === dirname(at)) return 0;
  }
}

/** The repository-relative paths in `git status --porcelain -z` fields (a rename gives its new and its old name), and how many entries there are. @param {string[]} fields */
function porcelainPaths(fields) {
  /** @type {string[]} */
  const paths = [];
  let entries = 0;
  for (let i = 0; i < fields.length; i++, entries++) {
    paths.push(fields[i].slice(3));
    if (/[RC]/.test(fields[i].slice(0, 2))) paths.push(fields[++i]);
  }
  return { paths, entries };
}

/** The branch a `## …` status line names; null when detached. @param {string} head */
function branchOf(head) {
  const line = head.slice(3);
  if (line.startsWith("HEAD (no branch)")) return null;
  return line.startsWith("No commits yet on ") ? line.slice("No commits yet on ".length) : line.split("...")[0];
}

/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e)).split("\n")[0];
