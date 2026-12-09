// Read-only access to Claude Code's `~/.claude.json` for `rx mcp` (docs/commands.md § rx mcp,
// "What it never does"). rx reads exactly two things from it: the keys of `projects` and
// `projects[<key>].disabledMcpServers`. It never writes the file.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isObject } from "../util.mjs";
import { esc } from "./names.mjs";

/** `$CLAUDE_CONFIG_DIR/.claude.json` when that variable is set and not blank, else `~/.claude.json`. @param {NodeJS.ProcessEnv} env */
export function claudeJsonPath(env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && dir.trim() ? join(dir, ".claude.json") : join(homedir(), ".claude.json");
}

/**
 * The `projects` object, or the ERROR message for the `claude-json` check.
 * @param {string} path
 * @returns {{ projects: Record<string, unknown> } | { error: string }}
 */
export function readProjects(path) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return { error: `${esc(path)} not found` };
    return { error: `${esc(path)} cannot be read: ${esc(/** @type {Error} */ (e).message)}` };
  }
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { error: `${esc(path)} does not parse as a JSON object` };
  }
  if (!isObject(doc)) return { error: `${esc(path)} does not parse as a JSON object` };
  const projects = /** @type {Record<string, unknown>} */ (doc).projects;
  if (!isObject(projects)) return { error: `${esc(path)}: projects is not an object` };
  return { projects: /** @type {Record<string, unknown>} */ (projects) };
}
