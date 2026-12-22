// `rx mcp setup|list|apply|apply-all|allow` (docs/commands.md § rx mcp): keeps the user's own
// list of MCP servers to switch off and writes it as `deniedMcpServers` entries into each Raycast
// extension's own `.claude/settings.local.json`, leaving on any server named after the extension.
//
//   src/mcp/names.mjs        server names, one-line escaping, canonical project paths
//   src/mcp/list.mjs         the list file, its filesystem policy, its publication, the lock
//   src/mcp/claude-json.mjs  the read-only view of ~/.claude.json
//   src/mcp/extension.mjs    the extension test and the keep-on rule
//   src/mcp/probe.mjs        the metadata probe (`ls`, the one documented exception to §1)
//   src/mcp/project.mjs      inspect, plan, the gitignore gate, and the one project-file writer
//
// rx never writes ~/.claude.json, never runs `claude`, and reads nothing under ~/.claude/. `list`
// and every --dry-run create or change nothing. Every check id of a subcommand is emitted exactly
// once per run, in the documented order.

import { resolve } from "node:path";
import { ArgError, RxError } from "../errors.mjs";
import { isObject, shellWord } from "../util.mjs";
import { claudeJsonPath, readProjects } from "../mcp/claude-json.mjs";
import { extensionTest, slugsFor } from "../mcp/extension.mjs";
import { McpConfigError, acquireLock, checkPolicy, mcpPaths, publishList, readList, releaseLock } from "../mcp/list.mjs";
import { canonical, esc, nameProblem, plural, sortNames } from "../mcp/names.mjs";
import { alreadyDeniedOwn, gitignoreGate, inspectProject, planAllow, planApply, writeProjectFile } from "../mcp/project.mjs";

export { _setListHooksForTests } from "../mcp/list.mjs";
export { _setProjectHooksForTests } from "../mcp/project.mjs";

/** @typedef {import("../verdict.mjs").Verdict} Verdict */
/** @typedef {import("../verdict.mjs").Detail} Detail */
/** @typedef {import("../mcp/list.mjs").McpList} McpList */
/** @typedef {import("../mcp/list.mjs").McpPaths} McpPaths */

const RESTART_NOTE = "restart or start Claude Code sessions in these projects after this; a session open now keeps its servers until it restarts";
const ALLOW_URL_NOTE = (/** @type {string} */ name, /** @type {string} */ file) => `entries matching by serverUrl or serverCommand are not checked; if ${esc(name)} stays off, look for them in ${esc(file)}`;

const SETUP_STEPS = ["mcp-config", "claude-json", "mcp-from", "mcp-save"];
const APPLY_STEPS = ["mcp-config", "claude-json", "mcp-targets", "mcp-files", "mcp-keep-on", "mcp-gitignore", "mcp-plan", "mcp-write", "mcp-verify"];
const ALLOW_STEPS = ["mcp-config", "mcp-targets", "mcp-files", "mcp-gitignore", "mcp-allow", "mcp-write", "mcp-verify", "mcp-exception"];

const rootFlag = /** @type {import("../args.mjs").Flag} */ ({ type: "string", value: "<dir>", help: "extension root (required unless the current directory resolves to one; an extension without commands needs it)" });
const dryRunFlag = /** @type {import("../args.mjs").Flag} */ ({ type: "boolean", help: "run every read and check and print the plan; take no lock and create or change nothing" });

/** @type {Record<string, string | { description: string, levels: Verdict[] }>} */
const CHECKS = {
  "mcp-config": { description: "the list file and its directory meet the filesystem policy, the list is well formed, and no lock file exists (N/A when no list is stored)", levels: ["PASS", "N/A", "ERROR"] },
  "claude-json": { description: "~/.claude.json read, read-only (N/A when not needed)", levels: ["PASS", "N/A", "ERROR"] },
  "mcp-from": { description: "the --from project entry's disabledMcpServers is a non-empty array of valid names", levels: ["PASS", "FAIL", "N/A"] },
  "mcp-save": { description: "the list was written (or would be, or is unchanged); WARN when a --remove name is not in it", levels: ["PASS", "WARN", "N/A", "ERROR"] },
  "mcp-targets": { description: "the targets are Raycast extensions (apply: the root; apply-all: every projects key in ~/.claude.json)", levels: ["PASS", "FAIL", "WARN", "N/A"] },
  "mcp-files": { description: "each target's .claude/settings.local.json can be rewritten in place (ownership, links, metadata probe, round-trip format)", levels: ["PASS", "FAIL", "N/A"] },
  "mcp-keep-on": { description: "projects that already deny a server named after the extension (report only)", levels: ["WARN", "N/A"] },
  "mcp-gitignore": { description: "each target's own shipped .gitignore excludes .claude/settings.local.json; rx writes nothing to a project that does not", levels: ["PASS", "FAIL", "N/A", "ERROR"] },
  "mcp-plan": { description: "the deniedMcpServers entries to add, per project", levels: ["PASS", "N/A"] },
  "mcp-allow": { description: "the entries exactly {\"serverName\": <name>} to remove; WARN when another entry still denies the name", levels: ["PASS", "WARN", "N/A"] },
  "mcp-write": { description: "each planned project file written (temp file, compare, rename, directory sync)", levels: ["PASS", "FAIL", "N/A", "ERROR"] },
  "mcp-verify": { description: "each written file holds what rx wrote", levels: ["PASS", "WARN", "N/A", "ERROR"] },
  "mcp-exception": { description: "the allow exception recorded in (or, with --undo, removed from) the list", levels: ["PASS", "N/A", "ERROR"] },
};

/** @param {string[]} ids */
const checksFor = (ids) => Object.fromEntries(ids.map((id) => [id, CHECKS[id]]));

const LIST_STATE = "$XDG_CONFIG_HOME/raycast-harness/mcp/list.json and its lock mcp/.rx-lock (directory 0700, files 0600)";
const BACKUP_STATE = "backs up each project file before replacing it, to $XDG_CONFIG_HOME/raycast-harness/mcp/backups/<id>/ (newest 10 kept per project)";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "mcp",
  summary: "keep your own list of MCP servers to switch off and write it as deniedMcpServers into each Raycast extension's .claude/settings.local.json",
  root: "none",
  network: "none; runs git (the ignore check) and one `ls` metadata probe per existing project file through execFile",
  state: `${LIST_STATE}; reads ~/.claude.json read-only; writes <root>/.claude/settings.local.json of target extensions whose own .gitignore excludes it, and ${BACKUP_STATE}`,
  subcommands: {
    setup: {
      name: "setup",
      summary: "create or change the list: import a project's disabledMcpServers from ~/.claude.json (--from), add or remove names",
      root: "none",
      flags: {
        "--from": { type: "string", value: "<dir>", help: "import projects[<dir>].disabledMcpServers from ~/.claude.json (read-only)" },
        "--add": { type: "string", value: "<name>", repeat: true, help: "add a server name (exact, case-sensitive); repeatable" },
        "--remove": { type: "string", value: "<name>", repeat: true, help: "remove a server name; repeatable; project files that already deny it keep it" },
        "--dry-run": dryRunFlag,
      },
      state: `writes ${LIST_STATE}; reads ~/.claude.json with --from`,
      checks: checksFor(SETUP_STEPS),
      data: { list: "string", dryRun: "boolean", before: "string[] | null", after: "string[] | null", added: "string[]", removed: "string[]", from: "{ dir, key, count } | null", publication: '"ok" | "renamed-unsynced" | "rename-failed" | null' },
      examples: ["rx mcp setup --from ../raycast-craft", "rx mcp setup --add MCP_DOCKER --remove \"claude.ai Slack\""],
    },
    list: {
      name: "list",
      summary: "print the stored list and its per-project exceptions (read-only)",
      root: "none",
      flags: {},
      state: `reads ${LIST_STATE}; creates nothing`,
      checks: checksFor(["mcp-config"]),
      data: { list: "string", servers: "string[] | null", exceptions: "Record<canonical path, string[]> | null" },
    },
    apply: {
      name: "apply",
      summary: "write the list into this extension's .claude/settings.local.json as deniedMcpServers entries",
      root: "required",
      flags: { "--root": rootFlag, "--dry-run": dryRunFlag },
      checks: checksFor(APPLY_STEPS),
      data: { list: "string", claudeJson: "string | null", dryRun: "boolean", projects: "[{ path, file, slugs, outcome, reason, newFile, added, keptOn, excepted, alreadyDeniedOwn, gitignored, leftoverTemp: { name, dev, ino } | null, backup: string | null, leftoverBackup: string | null }]", skipped: "null for apply" },
    },
    "apply-all": {
      name: "apply-all",
      summary: "apply to every Raycast extension among the projects in ~/.claude.json",
      root: "none",
      flags: { "--dry-run": dryRunFlag },
      checks: checksFor(APPLY_STEPS),
      data: { list: "string", claudeJson: "string | null", dryRun: "boolean", projects: "[{ path, file, slugs, outcome, reason, newFile, added, keptOn, excepted, alreadyDeniedOwn, gitignored, leftoverTemp: { name, dev, ino } | null, backup: string | null, leftoverBackup: string | null }]", skipped: '{ alias, "missing-dir", "no-package-json", "not-extension", "unreadable-package-json": string[], "unreadable-ai-config": string[] } | null' },
    },
    allow: {
      name: "allow",
      summary: "turn one server back on in this project: remove its exact deny entries and record an exception (--undo removes the exception)",
      root: "required",
      positionals: [{ name: "name", required: true, help: "the exact server name" }],
      flags: { "--undo": { type: "boolean", help: "remove the exception instead; touches no project file" }, "--root": rootFlag, "--dry-run": dryRunFlag },
      checks: checksFor(ALLOW_STEPS),
      data: { list: "string", dryRun: "boolean", undo: "boolean", path: "string | null", file: "string | null", removed: "number", nonExact: "number", exception: '"recorded" | "already" | "removed" | "absent" | "no-list" | null', publication: '"ok" | "renamed-unsynced" | "rename-failed" | null', leftoverTemp: "{ name, dev, ino } | null", backup: "string | null", leftoverBackup: "string | null" },
    },
  },
};

/**
 * Records results in a fixed check order and fills every check not yet emitted with an N/A.
 * @param {import("../verdict.mjs").Results} results @param {string[]} ids
 */
function sequence(results, ids) {
  /** @type {Set<string>} */
  const emitted = new Set();
  /** @type {string | null} */
  let current = null;
  return {
    /** @param {Verdict} verdict @param {string} id @param {string} message @param {Detail[]} [details] */
    record(verdict, id, message, details = []) {
      results.add(verdict, id, message, details);
      emitted.add(id);
    },
    /** @param {string} id */
    at(id) {
      current = id;
    },
    get current() {
      return current;
    },
    /** @param {string} id */
    has(id) {
      return emitted.has(id);
    },
    /** The first check not yet emitted, or null. */
    pending() {
      return ids.find((id) => !emitted.has(id)) ?? null;
    },
    /** Every check not yet emitted is `N/A <text>`. @param {string} text */
    rest(text) {
      for (const id of ids) if (!emitted.has(id)) results.na(id, text);
    },
  };
}

/** @param {Verdict[]} vs @returns {Verdict} */
function worst(vs) {
  for (const v of /** @type {Verdict[]} */ (["ERROR", "FAIL", "WARN"])) if (vs.includes(v)) return v;
  return "PASS";
}

/**
 * The list, read under the lock when `lock` asks for it. The lock is taken only when a list is
 * stored, unless `evenWithoutList` (setup creating the first list).
 * @param {McpPaths} paths @param {{ lock: boolean, evenWithoutList?: boolean }} o
 * @returns {{ list: McpList | null, token: string | null }}
 */
function loadList(paths, { lock, evenWithoutList = false }) {
  const { listPresent } = checkPolicy(paths);
  if (!lock || (!listPresent && !evenWithoutList)) return { list: readList(paths), token: null };
  const token = acquireLock(paths);
  try {
    return { list: readList(paths), token };
  } catch (e) {
    releaseLock(paths, token);
    throw e;
  }
}

/** @param {string} flag @param {unknown} v @returns {string[]} */
function namesArg(flag, v) {
  const list = Array.isArray(v) ? v.map(String) : [];
  for (const n of list) {
    const p = nameProblem(n);
    if (p) throw new ArgError(`${flag} ${JSON.stringify(n)} is not a valid server name: ${p}`);
  }
  return list;
}

/**
 * Turn a throw inside a subcommand into one ERROR, and mark the rest not reached. An McpConfigError
 * before mcp-config was emitted is mcp-config's; anything later goes to the check that was running,
 * or, when that one was already emitted, to the first check not yet emitted, so no check id is
 * ever emitted twice. (Publication failures never throw: publishList returns them as states.)
 * @param {unknown} e @param {ReturnType<typeof sequence>} seq
 */
function reportThrow(e, seq) {
  if (e instanceof McpConfigError && !seq.has("mcp-config")) {
    seq.record("ERROR", "mcp-config", e.message);
    seq.rest("not reached: mcp-config did not pass");
    return;
  }
  const id = seq.current && !seq.has(seq.current) ? seq.current : seq.pending();
  if (!id) throw e;
  const cause = e instanceof McpConfigError ? "mcp-config" : e instanceof RxError ? e.id : "internal";
  // An McpConfigError's message is escaped already; anything else is a raw message.
  const text = e instanceof McpConfigError ? e.message : esc((e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0]);
  seq.record("ERROR", id, `${cause}: ${text.trim() || "(no message)"}`);
  seq.rest(`not reached: ${id} did not pass`);
}

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run(ctx) {
  switch (ctx.args.subcommand) {
    case "setup":
      return setup(ctx);
    case "list":
      return list(ctx);
    case "apply":
    case "apply-all":
      return apply(ctx, ctx.args.subcommand === "apply-all");
    case "allow":
      return allow(ctx);
    default:
      throw new ArgError(`mcp needs a subcommand: ${Object.keys(spec.subcommands ?? {}).join(", ")}`);
  }
}

// ── setup ────────────────────────────────────────────────────────────────────────────────────

/** @param {import("../cli.mjs").CommandContext} ctx */
async function setup({ args, cwd, env, results }) {
  const from = typeof args.flags["--from"] === "string" ? args.flags["--from"] : null;
  const adds = namesArg("--add", args.flags["--add"]);
  const removes = namesArg("--remove", args.flags["--remove"]);
  if (!from && !adds.length && !removes.length) throw new ArgError("rx mcp setup needs at least one of --from, --add or --remove");
  const both = adds.find((n) => removes.includes(n));
  if (both !== undefined) throw new ArgError(`${JSON.stringify(both)} is given to both --add and --remove`);
  const dryRun = args.flags["--dry-run"] === true;
  const paths = mcpPaths();
  const data = {
    list: paths.list,
    dryRun,
    before: /** @type {string[] | null} */ (null),
    after: /** @type {string[] | null} */ (null),
    added: /** @type {string[]} */ ([]),
    removed: /** @type {string[]} */ ([]),
    from: /** @type {{ dir: string, key: string, count: number } | null} */ (null),
    publication: /** @type {import("../mcp/list.mjs").Publication | null} */ (null),
  };
  const seq = sequence(results, SETUP_STEPS);
  /** @type {string | null} */
  let token = null;
  try {
    // 1. mcp-config
    seq.at("mcp-config");
    const loaded = loadList(paths, { lock: !dryRun, evenWithoutList: true });
    token = loaded.token;
    const stored = loaded.list;
    data.before = stored ? stored.servers : null;
    if (stored) seq.record("PASS", "mcp-config", `read ${esc(paths.list)}: ${plural(stored.servers.length, "server", "servers")}`);
    else seq.record("PASS", "mcp-config", `no list yet; setup ${dryRun ? "would create" : "will create"} ${esc(paths.list)}`);

    // 2. claude-json, 3. mcp-from
    /** @type {string[]} */
    let imported = [];
    if (!from) {
      seq.record("N/A", "claude-json", "no --from");
      seq.record("N/A", "mcp-from", "no --from");
    } else {
      seq.at("claude-json");
      const cj = claudeJsonPath(env);
      const read = readProjects(cj);
      if ("error" in read) {
        seq.record("ERROR", "claude-json", read.error);
        seq.rest("not reached: claude-json did not pass");
        return { data };
      }
      seq.record("PASS", "claude-json", `read ${esc(cj)}`);
      seq.at("mcp-from");
      const resolved = resolve(cwd, from);
      const key = [resolved, canonical(resolved)].find((k) => Object.prototype.hasOwnProperty.call(read.projects, k));
      /** @param {string} message @param {Detail[]} [details] */
      const failFrom = (message, details) => {
        seq.record("FAIL", "mcp-from", message, details);
        seq.rest("not reached: mcp-from did not pass");
        return { data };
      };
      if (key === undefined) return failFrom(`no entry for ${esc(resolved)} in ${esc(cj)}`);
      const entry = read.projects[key];
      const where = `projects["${esc(key)}"].disabledMcpServers`;
      const disabled = isObject(entry) ? /** @type {Record<string, unknown>} */ (entry).disabledMcpServers : undefined;
      if (disabled !== undefined && !Array.isArray(disabled)) return failFrom(`${where} is not an array`);
      if (!Array.isArray(disabled) || disabled.length === 0) return failFrom(`${where} is absent or empty; turn servers off there with /mcp first, or use --add`);
      const bad = disabled.flatMap((n, i) => {
        const p = nameProblem(n);
        return p ? [{ text: `index ${i}: ${p}` }] : [];
      });
      if (bad.length) return failFrom(`${where} has ${plural(bad.length, "invalid name", "invalid names")}`, bad);
      imported = [...new Set(/** @type {string[]} */ (disabled))];
      data.from = { dir: resolved, key, count: imported.length };
      seq.record("PASS", "mcp-from", `${plural(imported.length, "server", "servers")} from projects["${esc(key)}"]`);
    }

    // 4. mcp-save
    seq.at("mcp-save");
    const before = stored ? stored.servers : [];
    const union = sortNames([...new Set([...before, ...imported, ...adds])]);
    const after = union.filter((n) => !removes.includes(n));
    data.after = after;
    data.added = after.filter((n) => !before.includes(n));
    data.removed = before.filter((n) => !after.includes(n));
    /** @type {Detail[]} */
    const details = [
      ...removes.filter((n) => !union.includes(n)).map((n) => ({ text: `${esc(n)} is not in the list` })),
      ...removes.filter((n) => union.includes(n)).map((n) => ({ text: `project files that already deny it keep it; use rx mcp allow ${shellWord(n)} --root <dir> per project` })),
    ];
    const verdict = removes.some((n) => !union.includes(n)) ? "WARN" : "PASS";
    const summary = `${plural(after.length, "server", "servers")} (+${data.added.length}, −${data.removed.length})`;
    if (stored && after.length === before.length && after.every((n, i) => n === before[i])) {
      seq.record(verdict, "mcp-save", `unchanged: ${plural(after.length, "server", "servers")} in ${esc(paths.list)}`, details);
      return { data };
    }
    if (dryRun) {
      seq.record(verdict, "mcp-save", `dry run: would write ${esc(paths.list)}: ${summary}`, details);
      return { data };
    }
    const pub = publishList(paths, { servers: after, exceptions: stored ? stored.exceptions : {} }, stored?.origin ?? null);
    data.publication = pub.state;
    if (pub.state === "ok") seq.record(verdict, "mcp-save", `wrote ${esc(paths.list)}: ${summary}`, details);
    else if (pub.state === "renamed-unsynced")
      seq.record("ERROR", "mcp-save", `wrote ${esc(paths.list)}: ${summary}, but its durability is not confirmed`, [{ text: /** @type {string} */ (pub.error) }, ...details]);
    else {
      data.after = null;
      seq.record("ERROR", "mcp-save", `could not write ${esc(paths.list)}`, [{ text: /** @type {string} */ (pub.error) }]);
    }
    return { data };
  } catch (e) {
    reportThrow(e, seq);
    return { data };
  } finally {
    if (token) releaseLock(paths, token);
  }
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────

/** @param {import("../cli.mjs").CommandContext} ctx */
async function list({ results }) {
  const paths = mcpPaths();
  const data = { list: paths.list, servers: /** @type {string[] | null} */ (null), exceptions: /** @type {Record<string, string[]> | null} */ (null) };
  /** @type {McpList | null} */
  let stored;
  try {
    stored = readList(paths);
  } catch (e) {
    if (!(e instanceof McpConfigError)) throw e;
    results.error("mcp-config", e.message);
    return { data };
  }
  if (!stored) {
    results.na("mcp-config", `no list stored at ${esc(paths.list)}; run rx mcp setup --from <dir> or --add <name>`);
    return { data };
  }
  data.servers = stored.servers;
  data.exceptions = stored.exceptions;
  results.pass("mcp-config", `${plural(stored.servers.length, "server", "servers")} in ${esc(paths.list)}`, [
    ...stored.servers.map((n) => ({ text: esc(n) })),
    ...Object.entries(stored.exceptions).flatMap(([p, names]) => names.map((n) => ({ text: `exception ${esc(p)}: ${esc(n)}` }))),
  ]);
  return { data };
}

// ── apply, apply-all ─────────────────────────────────────────────────────────────────────────

/**
 * @typedef {{
 *   path: string, file: string, slugs: string[],
 *   outcome: "refused" | "not-gitignored" | "gitignore-error" | "up-to-date" | "planned" | "aborted" | "write-refused" | "write-error" | "written-unsynced" | "written" | "changed-after" | "verify-error",
 *   reason: string | null, newFile: boolean | null,
 *   added: string[], keptOn: string[], excepted: string[], alreadyDeniedOwn: string[],
 *   gitignored: boolean | null,
 *   leftoverTemp: import("../mcp/project.mjs").LeftoverTemp | null,
 *   backup: string | null,
 *   leftoverBackup: string | null,
 * }} ProjectRow
 */

/**
 * @param {import("../cli.mjs").CommandContext} ctx
 * @param {boolean} all apply-all
 */
async function apply({ args, root, env, results }, all) {
  const dryRun = args.flags["--dry-run"] === true;
  const paths = mcpPaths();
  const data = {
    list: paths.list,
    claudeJson: /** @type {string | null} */ (null),
    dryRun,
    projects: /** @type {ProjectRow[]} */ ([]),
    skipped: /** @type {Record<string, number | string[]> | null} */ (null),
  };
  const seq = sequence(results, APPLY_STEPS);
  /** @type {string | null} */
  let token = null;
  try {
    // 1. mcp-config
    seq.at("mcp-config");
    const loaded = loadList(paths, { lock: !dryRun });
    token = loaded.token;
    const stored = loaded.list;
    if (!stored) {
      seq.record("N/A", "mcp-config", `no list stored at ${esc(paths.list)}; run rx mcp setup to use this`);
      seq.rest("not reached: no list stored");
      return { data };
    }
    seq.record("PASS", "mcp-config", `${plural(stored.servers.length, "server", "servers")} in ${esc(paths.list)}`);

    // 2. claude-json, 3. mcp-targets
    /** @type {{ path: string, pkg: Record<string, unknown> | null }[]} */
    let targets;
    if (!all) {
      seq.record("N/A", "claude-json", "apply reads no ~/.claude.json");
      seq.at("mcp-targets");
      const p = canonical(/** @type {string} */ (root));
      const t = extensionTest(p);
      if (t.outcome !== "extension") {
        seq.record("FAIL", "mcp-targets", `${esc(p)} is not a Raycast extension: ${t.outcome}: ${esc(t.reason ?? "")}`);
        seq.rest("not reached: mcp-targets did not pass");
        return { data };
      }
      seq.record("PASS", "mcp-targets", `${esc(p)} is a Raycast extension`);
      targets = [{ path: p, pkg: t.pkg }];
    } else {
      seq.at("claude-json");
      const cj = claudeJsonPath(env);
      data.claudeJson = cj;
      const read = readProjects(cj);
      if ("error" in read) {
        seq.record("ERROR", "claude-json", read.error);
        seq.rest("not reached: claude-json did not pass");
        return { data };
      }
      const keys = Object.keys(read.projects);
      seq.record("PASS", "claude-json", `read ${esc(cj)}: ${plural(keys.length, "project entry", "project entries")}`);
      seq.at("mcp-targets");
      const found = discover(keys);
      targets = found.targets;
      data.skipped = found.skipped;
      const s = found.skipped;
      const unreadable = [...s["unreadable-package-json"], ...s["unreadable-ai-config"]];
      const message = `${targets.length} of ${keys.length} project entries are Raycast extensions`;
      /** @type {Detail[]} */
      const details = [
        { text: `${s["no-package-json"]} no-package-json` },
        { text: `${s["missing-dir"]} missing-dir` },
        { text: `${s["not-extension"]} not-extension` },
        ...(s["unreadable-package-json"].length ? [{ text: `${s["unreadable-package-json"].length} unreadable-package-json` }] : []),
        ...(s["unreadable-ai-config"].length ? [{ text: `${s["unreadable-ai-config"].length} unreadable-ai-config` }] : []),
        { text: `${s.alias} alias` },
        ...found.unreadable.map((u) => ({ text: `${esc(u.path)}: ${u.outcome}: ${esc(u.reason)}; skipped` })),
      ];
      if (!targets.length) {
        seq.record("N/A", "mcp-targets", `no project entry in ${esc(cj)} is a Raycast extension`, details);
        seq.rest("not reached: mcp-targets did not pass");
        return { data };
      }
      seq.record(unreadable.length ? "WARN" : "PASS", "mcp-targets", message, details);
    }

    // 4. mcp-files
    seq.at("mcp-files");
    /** @type {{ row: ProjectRow, ins: import("../mcp/project.mjs").Inspection }[]} */
    const projects = [];
    for (const t of targets) {
      const ins = await inspectProject(t.path);
      /** @type {ProjectRow} */
      const row = { path: t.path, file: ins.file, slugs: slugsFor(t.pkg), outcome: "refused", reason: ins.refused, newFile: ins.newFile, added: [], keptOn: [], excepted: [], alreadyDeniedOwn: [], gitignored: null, leftoverTemp: null, backup: null, leftoverBackup: null };
      data.projects.push(row);
      projects.push({ row, ins });
    }
    const refused = projects.filter((p) => p.ins.refused);
    const inspected = projects.filter((p) => !p.ins.refused);
    if (refused.length)
      seq.record("FAIL", "mcp-files", `${refused.length} of ${plural(projects.length, "project file", "project files")} refused; rx writes nothing to ${refused.length === 1 ? "it" : "them"}`, refused.map((p) => ({ text: `${esc(p.row.path)}: ${/** @type {string} */ (p.ins.refused)}` })));
    else seq.record("PASS", "mcp-files", `${plural(projects.length, "project file", "project files")} inspected`);
    if (!inspected.length) {
      seq.rest("not reached: mcp-files did not pass");
      return { data };
    }

    // The merge is pure, so every inspected project's keep-on, exception and plan facts are known now.
    const plans = new Map(
      inspected.map((p) => {
        const plan = planApply(p.ins, { servers: stored.servers, exceptions: stored.exceptions[p.row.path] ?? [], slugs: p.row.slugs });
        const own = alreadyDeniedOwn(p.ins, p.row.slugs);
        p.row.keptOn = plan.keptOn.map((k) => k.name);
        p.row.excepted = plan.excepted;
        p.row.alreadyDeniedOwn = own.map((k) => k.name);
        return [p, { plan, own }];
      }),
    );

    // 5. mcp-keep-on
    seq.at("mcp-keep-on");
    const keepOn = inspected.filter((p) => /** @type {any} */ (plans.get(p)).own.length);
    if (keepOn.length)
      seq.record(
        "WARN",
        "mcp-keep-on",
        `${plural(keepOn.length, "project", "projects")} already deny a server named after the extension; rx leaves it`,
        keepOn.flatMap((p) =>
          /** @type {any} */ (plans.get(p)).own.map((/** @type {{ name: string, slug: string }} */ k) => ({
            text: `${esc(p.row.path)}: ${esc(k.name)} (slug ${k.slug}); rx mcp allow ${shellWord(k.name)} --root ${shellWord(p.row.path)} removes an exact entry; edit ${esc(p.row.file)} by hand for any other`,
          })),
        ),
      );
    else seq.record("N/A", "mcp-keep-on", "no project denies its own service");

    // 6. mcp-gitignore
    seq.at("mcp-gitignore");
    /** @type {typeof inspected} */
    const gated = [];
    /** @type {Detail[]} */
    const notIgnored = [];
    /** @type {Detail[]} */
    const undecided = [];
    for (const p of inspected) {
      const g = await gitignoreGate(p.row.path);
      if (g.status === "ignored") {
        p.row.gitignored = true;
        gated.push(p);
      } else if (g.status === "not-ignored") {
        p.row.gitignored = false;
        p.row.outcome = "not-gitignored";
        p.row.reason = `add the line .claude/settings.local.json to ${p.row.path}/.gitignore`;
        notIgnored.push({ text: `${esc(p.row.path)}: add the line .claude/settings.local.json to ${esc(p.row.path)}/.gitignore` });
      } else {
        p.row.outcome = "gitignore-error";
        p.row.reason = g.reason;
        undecided.push({ text: `${esc(p.row.path)}: its ignore rules could not be decided: ${esc(g.reason ?? "")}` });
      }
    }
    const n = inspected.length;
    if (!notIgnored.length && !undecided.length) seq.record("PASS", "mcp-gitignore", `${plural(n, "project excludes", "projects exclude")} .claude/settings.local.json in ${n === 1 ? "its" : "their"} own .gitignore`);
    else {
      const parts = [];
      if (notIgnored.length) parts.push(`${notIgnored.length} of ${plural(n, "project", "projects")} ${notIgnored.length === 1 ? "does" : "do"} not exclude .claude/settings.local.json in their own .gitignore`);
      if (undecided.length) parts.push(`${undecided.length} of ${plural(n, "project", "projects")} ${undecided.length === 1 ? "has" : "have"} ignore rules rx could not decide`);
      seq.record(undecided.length ? "ERROR" : "FAIL", "mcp-gitignore", `${parts.join("; ")}; rx writes nothing to them`, [...notIgnored, ...undecided]);
    }
    if (!gated.length) {
      seq.rest("not reached: mcp-gitignore did not pass");
      return { data };
    }

    // 7. mcp-plan
    seq.at("mcp-plan");
    /** @type {{ p: (typeof inspected)[number], text: string }[]} */
    const planned = [];
    /** @type {Detail[]} */
    const planDetails = [];
    let total = 0;
    for (const p of gated) {
      const { plan } = /** @type {any} */ (plans.get(p));
      let line = plan.added.length
        ? `${esc(p.row.path)}: ${p.ins.newFile ? "new file, " : ""}+${plan.added.length} ${plan.added.map(esc).join(", ")}`
        : `${esc(p.row.path)}: up to date`;
      if (plan.keptOn.length) line += `; kept on: ${plan.keptOn.map((/** @type {{ name: string, slug: string }} */ k) => `${esc(k.name)} (slug ${k.slug})`).join(", ")}`;
      if (plan.excepted.length) line += `; exception: ${plan.excepted.map(esc).join(", ")}`;
      planDetails.push({ text: line });
      if (plan.added.length) {
        p.row.outcome = "planned";
        p.row.added = plan.added;
        planned.push({ p, text: /** @type {string} */ (plan.text) });
        total += plan.added.length;
      } else p.row.outcome = "up-to-date";
    }
    if (!planned.length) {
      seq.record("N/A", "mcp-plan", "every project is up to date", planDetails);
      seq.rest("nothing to change");
      return { data };
    }
    seq.record("PASS", "mcp-plan", `${dryRun ? "dry run: would add" : "added"} ${plural(total, "entry", "entries")} across ${plural(planned.length, "project", "projects")}`, planDetails);
    if (dryRun) {
      seq.record("N/A", "mcp-write", "dry run");
      seq.record("N/A", "mcp-verify", "dry run");
      return { data };
    }

    // 8. mcp-write, 9. mcp-verify
    seq.at("mcp-write");
    const outcome = commitAll(planned.map(({ p, text }) => ({ row: p.row, ins: p.ins, text })), paths);
    // Nothing reached these files, so nothing was added to them.
    for (const { p } of planned) if (p.row.outcome === "aborted" || p.row.outcome === "write-refused" || p.row.outcome === "write-error") p.row.added = [];
    recordWrite(seq, outcome);
    return { data };
  } catch (e) {
    reportThrow(e, seq);
    return { data };
  } finally {
    if (token) releaseLock(paths, token);
  }
}

/**
 * apply-all's targets: every `projects` key, canonicalized and deduplicated, that passes the
 * extension test.
 * @param {string[]} keys
 */
function discover(keys) {
  /** @type {Map<string, true>} */
  const seen = new Map();
  let alias = 0;
  for (const k of keys) {
    const c = canonical(k);
    if (seen.has(c)) alias++;
    else seen.set(c, true);
  }
  /** @type {{ path: string, pkg: Record<string, unknown> | null }[]} */
  const targets = [];
  /** @type {{ path: string, outcome: string, reason: string }[]} */
  const unreadable = [];
  const skipped = { alias, "missing-dir": 0, "no-package-json": 0, "not-extension": 0, "unreadable-package-json": /** @type {string[]} */ ([]), "unreadable-ai-config": /** @type {string[]} */ ([]) };
  for (const path of seen.keys()) {
    const t = extensionTest(path);
    if (t.outcome === "extension") targets.push({ path, pkg: t.pkg });
    else if (t.outcome === "unreadable-package-json" || t.outcome === "unreadable-ai-config") {
      skipped[t.outcome].push(path);
      unreadable.push({ path, outcome: t.outcome, reason: t.reason ?? "" });
    } else skipped[t.outcome]++;
  }
  return { targets, skipped, unreadable };
}

/**
 * @typedef {{ row: { path: string, outcome: string, reason: string | null, leftoverTemp: import("../mcp/project.mjs").LeftoverTemp | null, backup: string | null, leftoverBackup: string | null }, ins: import("../mcp/project.mjs").Inspection, text: string }} Commit
 * @typedef {{ commits: Commit[], results: (import("../mcp/project.mjs").CommitResult | { aborted: string })[] }} CommitOutcome
 */

/**
 * Commit each planned project in order. An internal error stops committing: the project in
 * progress is write-error, every later one aborted.
 * @param {Commit[]} commits
 * @param {McpPaths} paths where backups live
 * @returns {CommitOutcome}
 */
function commitAll(commits, paths) {
  /** @type {CommitOutcome["results"]} */
  const out = [];
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    try {
      const r = writeProjectFile(c.ins, c.text, { paths });
      out.push(r);
      c.row.outcome = r.verify && r.verify !== "verified" ? r.verify : r.write;
      if (r.write !== "written") c.row.reason = r.detail;
      if (r.verifyDetail) c.row.reason = r.verifyDetail;
      c.row.leftoverTemp = r.leftoverTemp ?? null;
      c.row.backup = r.backup ?? null;
      c.row.leftoverBackup = r.leftoverBackup ?? null;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      out.push({ write: "write-error", detail: `${esc(c.ins.file)}: not written: ${esc(msg)}`, verify: null, verifyDetail: null });
      c.row.outcome = "write-error";
      c.row.reason = msg;
      c.row.backup = /** @type {{ backup?: string | null }} */ (e)?.backup ?? null;
      for (const later of commits.slice(i + 1)) {
        const why = `${esc(later.row.path)}: not written; the run stopped after an error in ${esc(c.row.path)}`;
        out.push({ aborted: why });
        later.row.outcome = "aborted";
        later.row.reason = why;
      }
      break;
    }
  }
  return { commits, results: out };
}

/**
 * mcp-write and mcp-verify for a set of commits. `blocking` (allow): a write-refused or
 * write-error result blocks the later checks, so verify is `not reached: mcp-write did not pass`.
 * @param {ReturnType<typeof sequence>} seq @param {CommitOutcome} o @param {{ blocking?: boolean }} [opts]
 */
function recordWrite(seq, o, opts = {}) {
  /** @type {Verdict[]} */
  const verdicts = [];
  /** @type {Detail[]} */
  const details = [];
  let written = 0;
  for (const r of o.results) {
    if ("aborted" in r) {
      verdicts.push("ERROR");
      details.push({ text: r.aborted });
      continue;
    }
    if (r.write === "written") written++;
    else if (r.write === "written-unsynced") {
      written++;
      verdicts.push("ERROR");
    } else verdicts.push(r.write === "write-refused" ? "FAIL" : "ERROR");
    details.push({ text: r.detail });
    if (r.pruneWarning) {
      verdicts.push("WARN");
      details.push({ text: r.pruneWarning });
    }
  }
  if (written) details.push({ text: RESTART_NOTE });
  const total = o.commits.length;
  const v = worst(verdicts);
  seq.record(v, "mcp-write", v === "PASS" ? `wrote ${plural(written, "project file", "project files")}` : `wrote ${written} of ${plural(total, "project file", "project files")}`, details);

  seq.at("mcp-verify");
  const done = o.results.filter((r) => !("aborted" in r) && r.verify !== null);
  if (!done.length) {
    seq.record("N/A", "mcp-verify", opts.blocking ? "not reached: mcp-write did not pass" : "nothing written");
    return;
  }
  const changed = done.filter((r) => !("aborted" in r) && r.verify === "changed-after");
  const unreadable = done.filter((r) => !("aborted" in r) && r.verify === "verify-error");
  const vd = [...changed, ...unreadable].map((r) => ({ text: /** @type {string} */ (/** @type {any} */ (r).verifyDetail) }));
  if (unreadable.length) seq.record("ERROR", "mcp-verify", `${plural(unreadable.length, "written file", "written files")} could not be read back`, vd);
  else if (changed.length) seq.record("WARN", "mcp-verify", `${plural(changed.length, "written file", "written files")} changed after rx wrote ${changed.length === 1 ? "it" : "them"}`, vd);
  else seq.record("PASS", "mcp-verify", "every written file holds what rx wrote");
}

/**
 * The read-only part of `allow <name>` for P: the extension test, inspection, the gitignore gate
 * and the removal plan, each computed only when the one before it passed. Nothing is emitted here;
 * allow reports from the stage it ends up committing with.
 * @param {string} P canonical root @param {string} name
 */
async function allowStage(P, name) {
  const t = extensionTest(P);
  if (t.outcome !== "extension") return { t, ins: null, g: null, plan: null };
  const ins = await inspectProject(P);
  if (ins.refused) return { t, ins, g: null, plan: null };
  const g = await gitignoreGate(P);
  if (g.status !== "ignored") return { t, ins, g, plan: null };
  return { t, ins, g, plan: planAllow(ins, name) };
}

// ── allow ────────────────────────────────────────────────────────────────────────────────────

/** @param {import("../cli.mjs").CommandContext} ctx */
async function allow({ args, root, results }) {
  const name = args.positionals.name;
  const problem = nameProblem(name);
  if (problem) throw new ArgError(`<name> ${JSON.stringify(name)} is not a valid server name: ${problem}`);
  const dryRun = args.flags["--dry-run"] === true;
  const undo = args.flags["--undo"] === true;
  const paths = mcpPaths();
  const P = canonical(/** @type {string} */ (root));
  const data = {
    list: paths.list,
    dryRun,
    undo,
    path: /** @type {string | null} */ (null),
    file: /** @type {string | null} */ (null),
    removed: 0,
    nonExact: 0,
    exception: /** @type {"recorded" | "already" | "removed" | "absent" | "no-list" | null} */ (null),
    publication: /** @type {import("../mcp/list.mjs").Publication | null} */ (null),
    leftoverTemp: /** @type {import("../mcp/project.mjs").LeftoverTemp | null} */ (null),
    backup: /** @type {string | null} */ (null),
    leftoverBackup: /** @type {string | null} */ (null),
  };
  const seq = sequence(results, ALLOW_STEPS);
  /** @type {string | null} */
  let token = null;
  try {
    // 1. mcp-config
    seq.at("mcp-config");
    const loaded = loadList(paths, { lock: !dryRun });
    token = loaded.token;
    let stored = loaded.list;
    // allow commits only under the lock. With a list stored, loadList took it already. With none,
    // allow takes it as soon as its plan needs a write, then starts over under the lock: the list,
    // inspection, the gate and the plan are all read again, and the run reports and commits from
    // that second stage. With nothing to write (or under --undo or --dry-run), no lock is taken.
    let stage = undo ? null : await allowStage(P, name);
    if (stage?.plan?.text && !dryRun && !token) {
      token = acquireLock(paths);
      stored = readList(paths);
      stage = await allowStage(P, name);
    }

    if (undo) {
      if (!stored) {
        seq.record("N/A", "mcp-config", `no list stored at ${esc(paths.list)}; there is no exception to remove`);
        seq.rest("not reached: no list stored");
        data.exception = "no-list";
        return { data };
      }
      seq.record("PASS", "mcp-config", `${plural(stored.servers.length, "server", "servers")} in ${esc(paths.list)}`);
      data.path = P;
      for (const id of ["mcp-targets", "mcp-files", "mcp-gitignore", "mcp-allow", "mcp-write", "mcp-verify"]) seq.record("N/A", id, "--undo touches no project file");
      seq.at("mcp-exception");
      const current = stored.exceptions[P] ?? [];
      if (!current.includes(name)) {
        data.exception = "absent";
        seq.record("N/A", "mcp-exception", `no exception ${esc(name)} for ${esc(P)}`);
        return { data };
      }
      if (dryRun) {
        data.exception = "removed";
        seq.record("PASS", "mcp-exception", `would remove exception ${esc(name)} for ${esc(P)}; the next rx mcp apply denies it again`);
        return { data };
      }
      const exceptions = { ...stored.exceptions };
      const left = current.filter((n) => n !== name);
      if (left.length) exceptions[P] = left;
      else delete exceptions[P];
      const pub = publishList(paths, { servers: stored.servers, exceptions }, stored.origin ?? null);
      data.publication = pub.state;
      if (pub.state === "ok") {
        data.exception = "removed";
        seq.record("PASS", "mcp-exception", `removed exception ${esc(name)} for ${esc(P)}; the next rx mcp apply denies it again`);
      } else if (pub.state === "renamed-unsynced") {
        data.exception = "removed";
        seq.record("ERROR", "mcp-exception", `removed exception ${esc(name)} for ${esc(P)} in ${esc(paths.list)}; directory sync failed, durability not confirmed`, [{ text: /** @type {string} */ (pub.error) }]);
      } else seq.record("ERROR", "mcp-exception", `could not remove exception ${esc(name)} for ${esc(P)}; rx did not change ${esc(paths.list)}`, [{ text: /** @type {string} */ (pub.error) }]);
      return { data };
    }

    if (stored) seq.record("PASS", "mcp-config", `${plural(stored.servers.length, "server", "servers")} in ${esc(paths.list)}`);
    else seq.record("N/A", "mcp-config", `no list stored at ${esc(paths.list)}; allow still removes exact entries but records no exception`);

    // 2. mcp-targets
    seq.at("mcp-targets");
    const { t, ins: staged, g: gate, plan: staged5 } = /** @type {Awaited<ReturnType<typeof allowStage>>} */ (stage);
    if (t.outcome !== "extension") {
      seq.record("FAIL", "mcp-targets", `${esc(P)} is not a Raycast extension: ${t.outcome}: ${esc(t.reason ?? "")}`);
      seq.rest("not reached: mcp-targets did not pass");
      return { data };
    }
    seq.record("PASS", "mcp-targets", `${esc(P)} is a Raycast extension`);
    data.path = P;

    // 3. mcp-files
    seq.at("mcp-files");
    const ins = /** @type {import("../mcp/project.mjs").Inspection} */ (staged);
    data.file = ins.file;
    if (ins.refused) {
      seq.record("FAIL", "mcp-files", "1 of 1 project file refused; rx writes nothing to it", [{ text: `${esc(P)}: ${ins.refused}` }]);
      seq.rest("not reached: mcp-files did not pass");
      return { data };
    }
    seq.record("PASS", "mcp-files", ins.newFile ? `${esc(ins.file)} does not exist; nothing to remove` : "1 project file inspected");

    // 4. mcp-gitignore
    seq.at("mcp-gitignore");
    const g = /** @type {NonNullable<typeof gate>} */ (gate);
    if (g.status === "not-ignored") {
      seq.record("FAIL", "mcp-gitignore", "1 of 1 project does not exclude .claude/settings.local.json in its own .gitignore; rx writes nothing to it", [{ text: `${esc(P)}: add the line .claude/settings.local.json to ${esc(P)}/.gitignore` }]);
      seq.rest("not reached: mcp-gitignore did not pass");
      return { data };
    }
    if (g.status === "error") {
      seq.record("ERROR", "mcp-gitignore", "1 of 1 project has ignore rules rx could not decide; rx writes nothing to it", [{ text: `${esc(P)}: its ignore rules could not be decided: ${esc(g.reason ?? "")}` }]);
      seq.rest("not reached: mcp-gitignore did not pass");
      return { data };
    }
    seq.record("PASS", "mcp-gitignore", "1 project excludes .claude/settings.local.json in its own .gitignore");

    // 5. mcp-allow
    seq.at("mcp-allow");
    const plan = /** @type {NonNullable<typeof staged5>} */ (staged5);
    data.removed = plan.removed.length;
    data.nonExact = plan.nonExact.length;
    const entries = Array.isArray(ins.doc?.deniedMcpServers) ? /** @type {unknown[]} */ (ins.doc?.deniedMcpServers) : [];
    const exactText = JSON.stringify({ serverName: name });
    /** @type {Detail[]} */
    const allowDetails = [
      ...plan.removed.map((i) => ({ text: `entry ${i}: ${esc(exactText)}: ${dryRun ? "would remove" : "removed"}` })),
      ...plan.nonExact.map((i) => ({ text: `entry ${i}: ${esc(JSON.stringify(entries[i]))} denies ${esc(name)} with other keys; edit ${esc(ins.file)} by hand` })),
      { text: ALLOW_URL_NOTE(name, ins.file) },
    ];
    const entryWord = (/** @type {number} */ k) => plural(k, "entry", "entries");
    if (plan.nonExact.length) seq.record("WARN", "mcp-allow", `${plan.nonExact.length} other ${plan.nonExact.length === 1 ? "entry" : "entries"} still deny ${esc(name)}; edit ${esc(ins.file)} by hand`, allowDetails);
    else if (plan.removed.length) seq.record("PASS", "mcp-allow", `${dryRun ? "dry run: would remove" : "removed"} ${entryWord(plan.removed.length)} {"serverName": "${esc(name)}"}`, allowDetails);
    else seq.record("N/A", "mcp-allow", `no entry {"serverName": "${esc(name)}"} in ${esc(ins.file)}`, allowDetails);

    // 6. mcp-write, 7. mcp-verify
    seq.at("mcp-write");
    /** @type {string | null} */
    let writeOutcome = null;
    if (!plan.text) {
      seq.record("N/A", "mcp-write", "nothing to change");
      seq.record("N/A", "mcp-verify", "nothing written");
    } else if (dryRun) {
      seq.record("N/A", "mcp-write", "dry run");
      seq.record("N/A", "mcp-verify", "dry run");
    } else {
      const row = { path: P, outcome: "planned", reason: /** @type {string | null} */ (null), leftoverTemp: /** @type {import("../mcp/project.mjs").LeftoverTemp | null} */ (null), backup: /** @type {string | null} */ (null), leftoverBackup: /** @type {string | null} */ (null) };
      if (!token) throw new Error("allow reached a project write without the lock");
      const o = commitAll([{ row, ins, text: plan.text }], paths);
      recordWrite(seq, o, { blocking: true });
      writeOutcome = row.outcome;
      data.leftoverTemp = row.leftoverTemp;
      data.backup = row.backup;
      data.leftoverBackup = row.leftoverBackup;
      if (writeOutcome === "write-refused" || writeOutcome === "write-error") {
        seq.rest("not reached: mcp-write did not pass");
        return { data };
      }
    }

    // 8. mcp-exception
    seq.at("mcp-exception");
    if (!stored) {
      data.exception = "no-list";
      seq.record("N/A", "mcp-exception", `no list stored at ${esc(paths.list)}; no exception recorded, so a later rx mcp apply has no list to re-add it`);
      return { data };
    }
    const current = stored.exceptions[P] ?? [];
    if (current.includes(name)) {
      data.exception = "already";
      seq.record("PASS", "mcp-exception", "exception already recorded");
      return { data };
    }
    if (dryRun) {
      data.exception = "recorded";
      seq.record("PASS", "mcp-exception", `would record exception ${esc(name)} for ${esc(P)}`);
      return { data };
    }
    const pub = publishList(paths, { servers: stored.servers, exceptions: { ...stored.exceptions, [P]: sortNames([...current, name]) } }, stored.origin ?? null);
    data.publication = pub.state;
    if (pub.state === "ok") {
      data.exception = "recorded";
      seq.record("PASS", "mcp-exception", `recorded exception ${esc(name)} for ${esc(P)}`);
    } else if (pub.state === "renamed-unsynced") {
      data.exception = "recorded";
      seq.record("ERROR", "mcp-exception", `exception ${esc(name)} for ${esc(P)} saved in ${esc(paths.list)}; directory sync failed, durability not confirmed`, [{ text: /** @type {string} */ (pub.error) }]);
    } else
      seq.record(
        "ERROR",
        "mcp-exception",
        `removed the deny from ${esc(ins.file)} but could not record the exception; the next rx mcp apply denies ${esc(name)} again; run rx mcp allow ${shellWord(name)} --root ${shellWord(P)} again`,
        [{ text: /** @type {string} */ (pub.error) }],
      );
    return { data };
  } catch (e) {
    reportThrow(e, seq);
    return { data };
  } finally {
    if (token) releaseLock(paths, token);
  }
}
