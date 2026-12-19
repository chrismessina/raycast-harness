// `rx status [--ext <slug>]` and `rx status --setup --add <dir>` (docs/commands.md § rx status): every
// open item across the user's extensions, its goal, its stage and who has the next step. It
// reports facts and re-derives no other command's verdict. Only --setup writes, and only fleet.json.

import { ArgError } from "../errors.mjs";
import { buildRows, clean, rowText } from "../status/board.mjs";
import { readFleet, updateFleet } from "../status/fleet.mjs";
import { readGithub } from "../status/github.mjs";
import { discover } from "../status/local.mjs";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "status",
  summary: "every open item across your extensions: its goal, where it stands and who has the next step",
  root: "none",
  flags: {
    "--ext": { type: "string", value: "<slug>", help: "one extension, with where each fact came from" },
    "--setup": { type: "boolean", help: "change which folders are scanned for checkouts (with --add, --remove)" },
    "--add": { type: "string", value: "<dir>", repeat: true, help: "with --setup: scan this folder's immediate children; repeatable" },
    "--remove": { type: "string", value: "<dir>", repeat: true, help: "with --setup: stop scanning this folder; repeatable" },
  },
  network: "GitHub API through the transport: the authenticated user, three raycast/extensions searches (your open PRs, your PRs closed in the last 30 days, open PRs requesting your review) and any PR a publication record names that they missed; none with --setup",
  state: "reads $XDG_CONFIG_HOME/raycast-harness/fleet.json and each checkout's repo/publication.json and repo/post-merge/; writes nothing, except that --setup writes fleet.json",
  checks: {
    "status-scope": { description: "what was read: items, checkouts, folders, GitHub", levels: ["PASS", "WARN"] },
    "status-you": { description: "items whose next step is yours", levels: ["PASS", "N/A"] },
    "status-claude": { description: "items whose next step is Claude's", levels: ["PASS", "N/A"] },
    "status-others": { description: "items waiting on someone else", levels: ["PASS", "N/A"] },
    "status-reviews": { description: "open PRs that request your review", levels: ["PASS", "N/A"] },
    "status-icebox": { description: "items with no observed activity for more than 7 days", levels: ["PASS", "N/A"] },
    "status-github": { description: "a GitHub read failed (named); its rows are missing", levels: ["ERROR"] },
    "status-local": { description: "a folder or checkout could not be read (named)", levels: ["ERROR"] },
    "status-setup": { description: "the folder list was saved; WARN when a --remove folder was not in it", levels: ["PASS", "WARN"] },
  },
  data: {
    rows: "[{ slug, slugs, goal, goalSource, item, stage, pr, url, author, owner, action, checkout, checkouts, lastActivityAt, section }]",
    partial: "boolean — a source could not be read",
    configured: "boolean — fleet.json exists",
    path: "string — with --setup: fleet.json",
    parents: "string[] — with --setup: the folders now scanned",
  },
};

let clock = Date.now;
/** Test hook: the time the board is read at; null restores the real clock. @param {(() => number) | null} fn */
export function _setNowForTests(fn) { clock = fn ?? Date.now; }

/** Section → its check id, heading and what an empty one says, in display order. */
const SECTIONS = /** @type {const} */ ([
  ["you", "status-you", "YOU", "nothing waiting on you"],
  ["claude", "status-claude", "CLAUDE", "nothing waiting on Claude"],
  ["others", "status-others", "OTHERS", "nothing waiting on anyone else"],
  ["reviews", "status-reviews", "REVIEW REQUESTS", "nobody is waiting on your review"],
  ["icebox", "status-icebox", "ICEBOX", "nothing has gone cold"],
]);

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ args, cwd, results, log }) {
  const list = (/** @type {string} */ flag) => /** @type {string[]} */ (args.flags[flag] ?? []);
  const add = list("--add");
  const remove = list("--remove");
  const ext = typeof args.flags["--ext"] === "string" ? args.flags["--ext"] : null;
  if (args.flags["--setup"] !== true) {
    if (add.length || remove.length) throw new ArgError("--add and --remove need --setup");
    return board({ ext, cwd, results, log });
  }
  if (ext !== null) throw new ArgError("--ext does not go with --setup");
  if (!add.length && !remove.length) throw new ArgError("rx status --setup needs at least one --add or --remove");
  const { path, parents, missing } = updateFleet({ add, remove, cwd });
  const details = parents.map((p) => ({ text: clean(p) }));
  const saved = clean(`saved ${path}: ${parents.length} folder(s)`);
  if (missing.length) results.warn("status-setup", `${saved}; not in the list: ${clean(missing.join(", "))}`, details);
  else results.pass("status-setup", saved, details);
  return { data: { path, parents } };
}

/** The board itself. @param {{ ext: string | null, cwd: string, results: import("../verdict.mjs").Results, log: (line: string) => void }} o */
async function board({ ext, cwd, results, log }) {
  const now = clock();
  const fleet = readFleet();
  log("reading local checkouts…\n");
  const local = await discover({ parents: fleet?.parents ?? [], cwd });
  log(`read ${local.checkouts.length} checkout(s); reading GitHub…\n`);
  const github = await readGithub({ now, publicationPrs: local.checkouts.flatMap((c) => c.publicationPr ?? []) });
  const partial = local.errors.length + github.errors.length > 0;

  const mine = (/** @type {string[]} */ slugs) => ext === null || slugs.includes(ext);
  const rows = buildRows({ checkouts: local.checkouts, authored: github.authored, inbound: github.inbound, now }).filter((r) => mine(r.slugs));
  const checkouts = local.checkouts.filter((c) => mine([c.slug]));

  const hint = fleet ? [] : [{ text: "local folders not configured; add one with rx status --setup --add <dir>" }];
  const scope = `${partial ? "partial: " : ""}${rows.length} open item(s) across ${new Set(rows.flatMap((r) => r.slugs)).size} extension(s) · ${checkouts.length} checkout(s) in ${fleet?.parents.length ?? 0} folder(s) · GitHub ${github.errors.length ? "not read in full" : "read in full"}`;
  if (ext !== null && !rows.length && !checkouts.length) results.warn("status-scope", `${partial ? "partial: " : ""}no open item and no checkout for ${clean(ext)}`, hint);
  else results.pass("status-scope", scope, hint);

  const suffix = partial ? " (partial)" : "";
  for (const [section, id, name, empty] of SECTIONS) {
    const here = rows.filter((r) => r.section === section);
    if (!here.length) results.na(id, `${name} · ${partial ? "none found" : empty}${suffix}`);
    else results.pass(id, `${name} · ${here.length}${suffix}`, here.flatMap((r) => [{ text: rowText(r, now) }, ...(ext === null ? [] : [{ text: sourceText(r) }])]));
  }
  for (const [id, errors] of /** @type {const} */ ([["status-github", github.errors], ["status-local", local.errors]])) {
    if (errors.length === 1) results.error(id, clean(errors[0]));
    else if (errors.length) results.error(id, `${errors.length} reads failed`, errors.map((e) => ({ text: clean(e) })));
  }
  return { data: { rows, partial, configured: fleet !== null } };
}

/** Under a row of `--ext`: where its facts came from. @param {import("../status/board.mjs").Row} r */
function sourceText(r) {
  const where = r.checkouts.length ? `checkout ${r.checkouts.join(", ")}` : "no checkout found";
  return clean(`  goal from ${r.goalSource}; ${where}; ${r.stage === "Merged" ? `merged ${r.lastActivityAt}, cleanup not recorded` : `last activity ${r.lastActivityAt ?? "unknown"}`}${r.url ? `; ${r.url}` : ""}`);
}
