// `rx status [--ext <slug>]` and `rx status --setup --add <dir>` (docs/commands.md § rx status): every
// open item across the user's extensions, its goal, its stage and who has the next step. It
// reports facts and re-derives no other command's verdict. Only --setup writes, and only fleet.json.

import { ArgError } from "../errors.mjs";
import { updateFleet } from "../status/fleet.mjs";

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
    rows: "[{ slug, slugs, goal, goalSource, item, stage, pr, url, author, owner, action, checkout, checkouts, cleanupRecorded, lastActivityAt, section }]",
    partial: "boolean — a source could not be read",
    configured: "boolean — fleet.json exists",
    path: "string — with --setup: fleet.json",
    parents: "string[] — with --setup: the folders now scanned",
  },
};

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ args, cwd, results }) {
  const list = (/** @type {string} */ flag) => /** @type {string[]} */ (args.flags[flag] ?? []);
  const add = list("--add");
  const remove = list("--remove");
  const ext = typeof args.flags["--ext"] === "string" ? args.flags["--ext"] : null;
  if (args.flags["--setup"] !== true) {
    if (add.length || remove.length) throw new ArgError("--add and --remove need --setup");
    results.na("status-scope", "not built yet");
    return { data: {} };
  }
  if (ext !== null) throw new ArgError("--ext does not go with --setup");
  if (!add.length && !remove.length) throw new ArgError("rx status --setup needs at least one --add or --remove");
  const { path, parents, missing } = updateFleet({ add, remove, cwd });
  const details = parents.map((text) => ({ text }));
  if (missing.length) results.warn("status-setup", `saved ${path}: ${parents.length} folder(s); not in the list: ${missing.join(", ")}`, details);
  else results.pass("status-setup", `saved ${path}: ${parents.length} folder(s)`, details);
  return { data: { path, parents } };
}
