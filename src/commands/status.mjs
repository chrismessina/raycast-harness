// `rx status [--ext <slug> [--ai] | --recent <n>] [--section <names>]` and `rx status --setup --add <dir>` (docs/commands.md § rx status): every
// open item across the user's extensions, its goal, its stage and who has the next step. It
// reports facts and re-derives no other command's verdict. Only --setup writes, and only fleet.json.

import { homedir } from "node:os";
import { ArgError } from "../errors.mjs";
import { buildRows, clean, mostRecent, rowText } from "../status/board.mjs";
import { AI_MODEL, aiRecap, checkoutLines, recapLines } from "../status/recap.mjs";
import { readFleet, updateFleet } from "../status/fleet.mjs";
import { readGithub } from "../status/github.mjs";
import { discover } from "../status/local.mjs";
import { folderNames, renderBoard } from "../status/view.mjs";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "status",
  summary: "every open item across your extensions: its goal, where it stands and who has the next step",
  root: "none",
  flags: {
    "--ext": { type: "string", value: "<slug>", help: "one extension: a recap of each item, from the facts on disk and GitHub" },
    "--ai": { type: "boolean", help: "with --ext: also ask Claude (claude -p, no tools) to write the recap as prose" },
    "--section": { type: "string", value: "<names>", repeat: true, help: "only these sections, comma-separated or repeated: you, claude, others, reviews, icebox" },
    "--recent": { type: "int", value: "<n>", help: "only the n extensions touched last, newest first (review requests always show)" },
    "--setup": { type: "boolean", help: "change which folders are scanned for checkouts (with --add, --remove)" },
    "--add": { type: "string", value: "<dir>", repeat: true, help: "with --setup: scan this folder's immediate children; repeatable" },
    "--remove": { type: "string", value: "<dir>", repeat: true, help: "with --setup: stop scanning this folder; repeatable" },
  },
  network: "GitHub API through the transport: the authenticated user, three raycast/extensions searches (your open PRs, your PRs closed in the last 30 days, open PRs requesting your review) and any PR a publication record names that they missed; none with --setup. With --ai, runs `claude -p` once, without tools, settings or MCP servers, and sends it the recap",
  state: "reads $XDG_CONFIG_HOME/raycast-harness/fleet.json and each checkout's repo/publication.json and repo/post-merge/; writes nothing, except that --setup writes fleet.json",
  checks: {
    "status-recap": { description: "with --ai: Claude's recap of the extension, or why there is none", levels: ["PASS", "WARN"] },
    "status-checkouts": { description: "with --ext: each checkout of the extension, where it was left and what is unreleased", levels: ["PASS", "N/A"] },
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
    rows: "[{ slug, slugs, goal, goalSource, item, stage, pr, url, author, summary, owner, action, checkout, checkouts, lastActivityAt, section, recap? }] — recap ([{ label, text, whole? }]) with --ext",
    aiRecap: "string | null — with --ai, Claude's recap",
    checkouts: "with --ext: [{ path, lines: [{ label, text, whole? }] }]",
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
export async function run({ args, cwd, results, log, terminal }) {
  const list = (/** @type {string} */ flag) => /** @type {string[]} */ (args.flags[flag] ?? []);
  const add = list("--add");
  const remove = list("--remove");
  const ext = typeof args.flags["--ext"] === "string" ? args.flags["--ext"] : null;
  const recent = typeof args.flags["--recent"] === "number" ? args.flags["--recent"] : null;
  if (recent === 0) throw new ArgError("--recent must be at least 1");
  if (recent !== null && ext !== null) throw new ArgError("--recent does not go with --ext");
  const ai = args.flags["--ai"] === true;
  if (ai && ext === null) throw new ArgError("--ai needs --ext <slug>");
  const named = list("--section").flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const known = SECTIONS.map(([s]) => s);
  for (const s of named) if (!known.includes(/** @type {any} */ (s))) throw new ArgError(`--section ${JSON.stringify(s)} is not one of ${known.join(", ")}`);
  if (list("--section").length && !named.length) throw new ArgError("--section needs at least one name");
  if (args.flags["--setup"] !== true) {
    if (add.length || remove.length) throw new ArgError("--add and --remove need --setup");
    return board({ ext, recent, ai, only: named.length ? new Set(named) : null, cwd, results, log, terminal: args.format ? null : terminal ?? null });
  }
  const stray = [ext !== null && "--ext", recent !== null && "--recent", named.length && "--section", ai && "--ai"].find(Boolean);
  if (stray) throw new ArgError(`${stray} does not go with --setup`);
  if (!add.length && !remove.length) throw new ArgError("rx status --setup needs at least one --add or --remove");
  const { path, parents, missing } = updateFleet({ add, remove, cwd });
  const details = parents.map((p) => ({ text: clean(p) }));
  const saved = clean(`saved ${path}: ${parents.length} folder(s)`);
  if (missing.length) results.warn("status-setup", `${saved}; not in the list: ${clean(missing.join(", "))}`, details);
  else results.pass("status-setup", saved, details);
  return { data: { path, parents } };
}

/** The board itself. @param {{ ext: string | null, recent: number | null, ai: boolean, only: Set<string> | null, cwd: string, results: import("../verdict.mjs").Results, log: (line: string) => void, terminal: import("../cli.mjs").Terminal | null }} o */
async function board({ ext, recent, ai, only, cwd, results, log, terminal }) {
  const now = clock();
  const fleet = readFleet();
  log("reading local checkouts…\n");
  const local = await discover({ parents: fleet?.parents ?? [], cwd });
  log(`read ${local.checkouts.length} checkout(s); reading GitHub…\n`);
  const github = await readGithub({ now, publicationPrs: local.checkouts.flatMap((c) => c.publicationPr ?? []) });
  const partial = local.errors.length + github.errors.length > 0;

  const mine = (/** @type {string[]} */ slugs) => ext === null || slugs.includes(ext);
  const open = buildRows({ checkouts: local.checkouts, authored: github.authored, inbound: github.inbound, now }).filter((r) => mine(r.slugs));
  const shownSections = SECTIONS.filter(([s]) => only === null || only.has(s));
  const rows = (recent === null ? open : mostRecent(open, recent)).filter((r) => only === null || only.has(r.section));
  const checkouts = local.checkouts.filter((c) => mine([c.slug]));

  const hint = fleet ? [] : [{ text: "local folders not configured; add one with rx status --setup --add <dir>" }];
  const owned = (/** @type {typeof rows} */ list) => new Set(list.filter((r) => r.item !== "inbound").map((r) => r.slug)).size;
  const within = only === null ? "" : ` in ${shownSections.map(([s]) => s).join(", ")}`;
  const count = recent === null ? `${rows.length} open item(s)${within} across ${new Set(rows.flatMap((r) => r.slugs)).size} extension(s)` : `${rows.length} of ${open.length} open item(s)${within}, the ${owned(rows)} most recent of ${owned(open)} extension(s)`;
  const scope = `${partial ? "partial: " : ""}${count} · ${checkouts.length} checkout(s) in ${fleet?.parents.length ?? 0} folder(s) · GitHub ${github.errors.length ? "not read in full" : "read in full"}`;
  if (ext !== null && !open.length && !checkouts.length) results.warn("status-scope", `${partial ? "partial: " : ""}no open item or checkout found for ${clean(ext)}`, hint);
  else results.pass("status-scope", scope, hint);

  const suffix = partial ? " (partial)" : "";
  const names = folderNames([...checkouts.map((c) => c.path), ...rows.flatMap((r) => r.checkouts)]);
  const recapOf = (/** @type {typeof rows[number]} */ r) => recapLines(r, names, now);
  if (ext !== null) for (const r of rows) Object.assign(r, { recap: recapOf(r) });
  /** @type {string | null} */
  let aiText = null;
  /** @type {{ text: string, by: string } | { why: string } | null} */
  let aiShown = null;
  const mineOut = ext === null ? [] : checkouts.map((c) => ({ name: names.get(c.path) ?? c.path, path: c.path, lines: checkoutLines(c, now) }));
  if (ai) {
    log("asking Claude for a recap…\n");
    const said = rows.length ? await aiRecap([...rows.map((r) => ({ head: rowText(r, now), lines: recapOf(r) })), ...mineOut.map(({ name, lines }) => ({ head: `checkout ${name}`, lines }))], [...local.errors, ...github.errors]) : { ok: /** @type {const} */ (false), why: `no item found${only === null ? "" : " in the selected sections"}${partial ? " (partial)" : ""}` };
    if (said.ok) {
      aiText = said.text;
      aiShown = { text: said.text, by: `Claude (${AI_MODEL})` };
      results.pass("status-recap", `recap by Claude (${AI_MODEL})`, said.text.split(/\n+/).map((t) => ({ text: clean(t) })).filter((d) => d.text.trim()));
    } else {
      aiShown = { why: said.why };
      results.warn("status-recap", clean(`no recap: ${said.why}`));
    }
  }
  if (ext !== null) {
    if (!mineOut.length) results.na("status-checkouts", `CHECKOUTS · none found${partial ? " (partial)" : ""}`);
    else results.pass("status-checkouts", `CHECKOUTS · ${mineOut.length}`, mineOut.flatMap(({ name, lines }) => [{ text: clean(name) }, ...lines.map((l) => ({ text: clean(`  ${l.label}: ${l.text}`) }))]));
  }
  const sections = shownSections.map(([section, id, name, empty]) => ({ id, name, rows: rows.filter((r) => r.section === section), empty: `${partial ? "none found" : recent !== null && section !== "reviews" ? "none among the most recent" : empty}${suffix}` }));
  for (const { id, name, rows: here, empty } of sections) {
    if (!here.length) results.na(id, `${name} · ${empty}`);
    else results.pass(id, `${name} · ${here.length}${suffix}`, here.flatMap((r) => [{ text: rowText(r, now) }, ...(ext === null ? [] : recapOf(r).map((l) => ({ text: clean(`  ${l.label}: ${l.text}`) })))]));
  }
  for (const [id, errors] of /** @type {const} */ ([["status-github", github.errors], ["status-local", local.errors]])) {
    if (errors.length === 1) results.error(id, clean(errors[0]));
    else if (errors.length) results.error(id, `${errors.length} reads failed`, errors.map((e) => ({ text: clean(e) })));
  }
  const data = { rows, partial, configured: fleet !== null, ...(ai ? { aiRecap: aiText } : {}), ...(ext === null ? {} : { checkouts: mineOut.map(({ path, lines }) => ({ path, lines })) }) };
  if (!terminal) return { data };
  const stdout = renderBoard({ ...terminal, scope: results.items[0], aiRecap: aiShown, errors: results.items.filter((r) => r.verdict === "ERROR"), sections, now, home: homedir(), recap: ext === null ? null : recapOf, checkouts: ext === null ? null : mineOut });
  return { data, transport: { stdout, exit: results.exit } };
}
