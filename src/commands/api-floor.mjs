// `rx api-floor --preset f [--root d] [--json]`: is @raycast/api at or above the floor the preset's
// dependency policy sets for this extension? Policy comes only from the preset (plan 4.7, 4.16;
// plan-review-1 #7; Q8). Publication status comes only from rx stale's baseline.json.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAiConfig } from "../ai-config.mjs";
import { RxError } from "../errors.mjs";
import { run as exec } from "../exec.mjs";
import { compareSemver } from "../preset/applies.mjs";
import { loadPreset } from "../preset/load.mjs";
import { loadSources, readLockfile } from "../preflight/context.mjs";
import { readStaleBaseline } from "../published-copy.mjs";
import { lineOf, loadTypeScript, parse, propertyName, unwrap } from "../typescript.mjs";

const PKG = "@raycast/api";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "api-floor",
  summary: "check @raycast/api (lockfile and manifest) against the preset's dependency floors; npm currency is advisory",
  root: "required",
  flags: {
    "--root": { type: "string", value: "<dir>", help: "extension root" },
    "--preset": { type: "string", value: "<file>", required: true, help: "preset JSON holding dependencies.api" },
    "--extension-typescript": { type: "boolean", help: "parse src/ with the extension's installed typescript (which loads and runs that package's code, as a build would) to find the version-gated features it uses; `rx gates` passes it. Without it a text scan finds them, and reads string text as code" },
  },
  network: "optional: `npm view @raycast/api version` for the currency advisory; unreachable → N/A api-currency, the floor checks still run",
  state: "reads repo/stale/baseline.json (written by rx stale) for the publication status",
  data: {
    policy: "\"existing-1x\" | \"2x\"",
    floor: "string",
    resolved: "string — lockfile-resolved @raycast/api",
    range: "string | null — the manifest range",
    latest: "string | null — npm latest, null when unreachable",
    publication: "\"new\" | \"existing\" | \"unknown\"",
    features: "{ id, first, where }[] — the version-gated features in use; `where` is `package.json <path>`, `<ai file> <key>` or `<file>:<line>`, suffixed ` (text scan)` when not parsed",
  },
  // `levels` is what `rx preset check` reads: a `report` rule may bind the two advisory checks, never the two that can FAIL.
  checks: {
    "api-floor-lockfile": { description: "lockfile-resolved @raycast/api ≥ the selected policy's floor", levels: ["PASS", "FAIL"] },
    "api-floor-manifest": { description: "the manifest range's lower bound ≥ the floor (WARN below; WARN when no range)", levels: ["PASS", "WARN"] },
    "api-floor-new": { description: "a brand-new extension (rx stale: published false) is on 2.x", levels: ["PASS", "FAIL", "N/A"] },
    "api-currency": { description: "lockfile-resolved @raycast/api equals npm latest (WARN behind; N/A npm unreachable)", levels: ["PASS", "WARN", "N/A"] },
    "api-floor-features": { description: "every version-gated feature the extension uses (src/rules/api-features.json: widgets, HUD actions, AI capabilities, newer icons) is at or above its first version: FAIL when the lockfile is below a manifest feature's; WARN when it is below a source feature's (tsc fails a real use anyway; found by parsing with --extension-typescript, else by a text scan), or when the manifest range admits a version below any feature's, or when an ai.json/ai.yaml could not be read; N/A when none is used", levels: ["PASS", "WARN", "FAIL", "N/A"] },
  },
  examples: ["rx api-floor --preset presets/chrismessina.json"],
};

/** @returns {Promise<string | null>} npm latest for @raycast/api, or null when unreachable */
async function npmLatest() {
  try {
    const r = await exec("npm", ["view", PKG, "version", "--json"], { timeoutMs: 20_000 });
    if (r.code !== 0) return null;
    const v = JSON.parse(r.stdout);
    return typeof v === "string" && /^\d+\.\d+\.\d+/.test(v) ? v : null;
  } catch {
    return null;
  }
}

let registry = npmLatest;
/** Test hook: replace the npm lookup (tests never reach the network). @param {() => Promise<string | null>} fn */
export function _setRegistry(fn) { registry = fn; }

const FULL = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const XRANGE = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;

/**
 * The lowest version one comparator admits, as a lower bound; `null` for "no lower bound"
 * (`<`, `<=`, `*`); `undefined` when the comparator is not understood.
 * @param {string} c
 * @returns {string | null | undefined}
 */
function comparatorLowerBound(c) {
  const m = c.match(/^(>=|<=|>|<|=|\^|~)?\s*(.*)$/);
  if (!m) return undefined;
  const op = m[1] ?? "";
  const v = m[2].trim();
  if (op === "<" || op === "<=") return null;
  const full = v.match(FULL);
  if (full) {
    if (op === ">") {
      // The smallest version above an exact release is the next patch; above a prerelease it is
      // not representable here, so the range is reported as not understood.
      if (full[4]) return undefined;
      return `${full[1]}.${full[2]}.${Number(full[3]) + 1}`;
    }
    return `${full[1]}.${full[2]}.${full[3]}${full[4] ?? ""}`; // prerelease kept; build metadata dropped
  }
  const x = v.match(XRANGE);
  if (x) {
    if (op === ">") return undefined;
    const num = (/** @type {string | undefined} */ s) => (s !== undefined && /^\d+$/.test(s) ? s : null);
    const major = num(x[1]);
    if (major === null) return null; // `*`, `x`
    return `${major}.${num(x[2]) ?? 0}.${num(x[3]) ?? 0}`;
  }
  return undefined;
}

/**
 * The lowest version a manifest range admits, or null when the range is not understood (the
 * caller then WARNs; a bound is never invented). Semver semantics: `||` unions take the lowest
 * bound of any set; a space-separated comparator set takes the highest lower bound of its
 * comparators; `a - b` hyphen ranges start at `a`; prerelease identifiers are kept and order
 * below their release (`^1.104.25-beta.1` admits 1.104.25-beta.1); `>x.y.z` starts at the next
 * patch; `<`/`<=` contribute no lower bound.
 * @param {string} range
 */
export function rangeLowerBound(range) {
  /** @type {string[]} */
  const bounds = [];
  for (const part of range.split("||")) {
    const set = part.trim();
    if (set === "" || set === "*" || set === "latest") { bounds.push("0.0.0"); continue; }
    const hyphen = set.match(/^(\S+)\s+-\s+(\S+)$/);
    const comparators = hyphen ? [hyphen[1]] : set.split(/\s+/);
    let setBound = "0.0.0";
    for (const c of comparators) {
      const b = comparatorLowerBound(c);
      if (b === undefined) return null;
      if (b !== null && compareSemver(b, setBound) > 0) setBound = b;
    }
    bounds.push(setBound);
  }
  return bounds.sort(compareSemver)[0] ?? null;
}

const FEATURES_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "rules", "api-features.json");

/**
 * @typedef {{ object: string, names: string[] }} MemberUse `Object.name` for one of `names`
 * @typedef {{ name: string, props: string[] }} CallUse a `name(…)` call with an object-literal argument carrying one of `props`
 * @typedef {{ id: string, first: string, manifest?: string, member?: MemberUse, identifier?: string, call?: CallUse }} ApiFeature
 * @typedef {{ id: string, first: string, where: string, evidence: "manifest" | "source" }} FeatureUse
 */

/** @returns {ApiFeature[]} */
function loadFeatures() {
  return JSON.parse(readFileSync(FEATURES_FILE, "utf8")).features;
}

/** Is a manifest value a use? Anything but absent, null, "" or []. @param {unknown} v */
const present = (v) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The text-scan form of a source feature: a regex over comment-stripped source. It reads string
 * text as code, so a hit is only ever a WARN; a call's arguments may nest one level of
 * parentheses, which keeps the match inside that call.
 * @param {ApiFeature} f
 */
function textPatterns(f) {
  /** @type {RegExp[]} */
  const res = [];
  if (f.member) res.push(new RegExp(String.raw`\b${esc(f.member.object)}\.(?:${f.member.names.map(esc).join("|")})\b`));
  if (f.identifier) res.push(new RegExp(String.raw`\b${esc(f.identifier)}\b`));
  if (f.call) res.push(new RegExp(String.raw`\b${esc(f.call.name)}\s*\((?:[^()]|\([^()]*\))*?\b(?:${f.call.props.map(esc).join("|")})\s*:`));
  return res;
}

/**
 * The first parsed use of a source feature in one file, as a 1-based line, or 0. Strings, JSX
 * text and comments are never code here.
 * @param {any} ts @param {any} sf @param {ApiFeature} f
 */
function parsedUse(ts, sf, f) {
  let line = 0;
  const callee = (/** @type {any} */ e) => {
    e = unwrap(ts, e);
    if (ts.isIdentifier(e)) return e.text;
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    return null;
  };
  /** @param {any} node */
  const visit = (node) => {
    if (line) return;
    let hit = false;
    if (f.member && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === f.member.object && f.member.names.includes(node.name.text)) hit = true;
    else if (f.identifier && ts.isIdentifier(node) && node.text === f.identifier) hit = true;
    else if (f.call && ts.isCallExpression(node) && callee(node.expression) === f.call.name) {
      hit = node.arguments.some((/** @type {any} */ a) => {
        const o = unwrap(ts, a);
        return ts.isObjectLiteralExpression(o) && o.properties.some((/** @type {any} */ p) =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && f.call?.props.includes(propertyName(ts, p.name) ?? ""));
      });
    }
    if (hit) line = lineOf(sf, node.getStart(sf));
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return line;
}

/**
 * The version-gated features an extension uses, first evidence each. With `ts` (the extension's
 * own compiler, `--extension-typescript`) each file is parsed; a file that does not parse, or no
 * `ts` at all, falls back to the text scan, and its evidence says so.
 * @param {any} pkg the parsed package.json
 * @param {{ rel: string, code: string, raw?: string }[]} sources comment-stripped `code` for the text scan; `raw`, the file as written, is what is parsed (comment stripping is itself a lexer, and one that misreads `//` inside JSX text)
 * @param {ApiFeature[]} features
 * @param {any} [ts]
 * @param {ReturnType<typeof readAiConfig>} [ai] the external AI configuration, whose keys replace those of package.json's `ai`
 * @returns {FeatureUse[]}
 */
export function featuresInUse(pkg, sources, features, ts = null, ai = null) {
  // What the file says replaces package.json's value, so a value rx could not read there leaves none.
  const manifest = !ai ? pkg : { ...pkg, ai: ai.keys ? { ...pkg.ai, ...Object.fromEntries(ai.unsure.map((k) => [k, undefined])), ...ai.keys } : undefined };
  /** @type {FeatureUse[]} */
  const used = [];
  const parsed = sources.map((s) => {
    const p = ts ? parse(ts, s.rel, s.raw ?? s.code) : null;
    return { ...s, sf: p?.ok ? p.sf : null };
  });
  for (const f of features) {
    if (f.manifest && present(f.manifest.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), manifest))) {
      const key = f.manifest.replace(/^ai\./, "");
      const external = key !== f.manifest && ai?.keys && Object.hasOwn(ai.keys, key);
      used.push({ id: f.id, first: f.first, where: external ? `${ai?.file} ${key}` : `package.json ${f.manifest}`, evidence: "manifest" });
      continue;
    }
    const res = textPatterns(f);
    if (!res.length) continue;
    /** @type {string | null} */
    let where = null;
    for (const s of parsed) {
      if (s.sf) {
        const line = parsedUse(ts, s.sf, f);
        if (line) { where = `${s.rel}:${line}`; break; }
        continue;
      }
      let best = -1;
      for (const re of res) {
        const m = re.exec(s.code);
        if (m && (best < 0 || m.index < best)) best = m.index;
      }
      if (best >= 0) { where = `${s.rel}:${s.code.slice(0, best).split("\n").length} (text scan)`; break; }
    }
    if (where) used.push({ id: f.id, first: f.first, where, evidence: "source" });
  }
  return used;
}

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ args, root, cwd, results, log }) {
  if (!root) throw new RxError("api-floor needs an extension root", { id: "root" });
  const loaded = loadPreset(/** @type {string} */ (args.flags["--preset"]), cwd);
  const policies = loaded.preset.dependencies?.api;
  if (!policies) throw new RxError(`preset ${loaded.path} has no dependencies.api block`, { id: "input" });

  const lock = readLockfile(root);
  if (!lock.present) throw new RxError(`no package-lock.json in ${root}; run npm install`, { id: "api-floor-lockfile" });
  const resolved = lock.resolved(PKG);
  if (!resolved) throw new RxError(`${PKG} is not resolved in the lockfile`, { id: "api-floor-lockfile" });
  const major = Number(resolved.split(".")[0]);
  /** @type {"existing-1x" | "2x"} */
  let policy;
  if (major === 1) policy = "existing-1x";
  else if (major === 2) policy = "2x";
  else throw new RxError(`${PKG} ${resolved} has major ${major}; the preset defines policies for 1.x and 2.x only`, { id: "api-floor-lockfile" });
  const floor = policies[policy].floor;

  // Publication status: only from rx stale's baseline. Missing or malformed → unknown.
  /** @type {"new" | "existing" | "unknown"} */
  let publication = "unknown";
  try {
    const j = await readStaleBaseline(root);
    if (typeof j?.published === "boolean") publication = j.published ? "existing" : "new";
  } catch (e) {
    log(`api-floor: baseline unreadable: ${/** @type {Error} */ (e).message}\n`);
  }

  if (compareSemver(resolved, floor) >= 0) results.pass("api-floor-lockfile", `${PKG} ${resolved} ≥ floor ${floor} (policy ${policy})`);
  else results.fail("api-floor-lockfile", `${PKG} ${resolved} is below the ${policy} floor ${floor}`);

  /** @type {any} */
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch { pkg = null; }
  const r = pkg?.dependencies?.[PKG];
  /** @type {string | null} */
  const range = typeof r === "string" ? r : null;
  const lower = range === null ? null : rangeLowerBound(range);
  if (range === null) results.warn("api-floor-manifest", `${PKG} has no range in package.json dependencies`);
  else {
    if (lower === null) results.warn("api-floor-manifest", `range ${JSON.stringify(range)} not understood; check its lower bound against ${floor} by hand`);
    else if (compareSemver(lower, floor) >= 0) results.pass("api-floor-manifest", `range ${range} starts at ${lower} ≥ ${floor}`);
    else results.warn("api-floor-manifest", `range ${range} admits ${lower}, below the floor ${floor}`);
  }

  if (publication === "existing") results.na("api-floor-new", "published extension");
  else if (publication === "unknown") results.na("api-floor-new", "run rx stale first to learn whether the extension is published");
  else if (major === 1) results.fail("api-floor-new", `new extensions start on 2.x (policy ${policies.new}); ${PKG} resolves to ${resolved}`);
  else results.pass("api-floor-new", `new extension on ${resolved} (2.x)`);

  const ts = args.flags["--extension-typescript"] === true ? loadTypeScript(root) : null;
  const ai = readAiConfig(root);
  const table = loadFeatures();
  const aiKeys = table.flatMap((f) => (f.manifest?.startsWith("ai.") ? [f.manifest.slice(3)] : []));
  const aiUnsure = aiKeys.filter((k) => ai?.unsure.includes(k));
  const features = featuresInUse(pkg ?? {}, loadSources(root).map((s) => ({ ...s, raw: ts ? readFileSync(s.file, "utf8") : undefined })), table, ts, ai);
  const tag = (/** @type {FeatureUse} */ u) => `${u.id} (${u.where}) needs ${u.first}`;
  const lockLow = features.filter((u) => compareSemver(resolved, u.first) < 0);
  // Only exact manifest evidence FAILs: tsc cannot see a manifest key. Source evidence is a pattern
  // match, and a real use of an export the lockfile lacks already fails tsc, so it WARNs.
  const lockFail = lockLow.filter((u) => u.evidence === "manifest");
  const lockWarn = lockLow.filter((u) => u.evidence === "source");
  // A range not understood (lower null with a range) is already a WARN on api-floor-manifest; it is
  // not read as admitting anything here.
  const rangeLow = features.filter((u) => !lockLow.includes(u) && (range === null || (lower !== null && compareSemver(lower, u.first) < 0)));
  const notes = [
    lockWarn.length ? `${PKG} ${resolved} is below what these need (tsc fails too if the use is real): ${lockWarn.map(tag).join("; ")}` : "",
    rangeLow.length ? `range ${range ?? "(none)"} admits ${lower ?? "any version"}, below what these need: ${rangeLow.map(tag).join("; ")}; raise the range's lower bound` : "",
    ai && (!ai.keys || aiUnsure.length) ? `${ai.file}${ai.keys ? ` ${aiUnsure.join(", ")}` : ""} not read (rx reads plain JSON and plain block YAML); check by hand whether it declares ${aiUnsure.join(", ") || aiKeys.join(", ")}` : "",
  ].filter(Boolean);
  if (!features.length && !notes.length) results.na("api-floor-features", "no version-gated feature in use");
  else if (lockFail.length) results.fail("api-floor-features", [`${PKG} ${resolved} is below what these features need: ${lockFail.map(tag).join("; ")}`, ...notes].join("; also "));
  else if (notes.length) results.warn("api-floor-features", notes.join("; also "));
  else results.pass("api-floor-features", `${resolved}${lower === null ? ` covers (range ${JSON.stringify(range)} not understood, so not checked)` : ` and range ${range} cover`} ${features.map((u) => `${u.id} (${u.first})`).join(", ")}`);

  const latest = await registry();
  if (latest === null) results.na("api-currency", "npm unreachable");
  else if (compareSemver(resolved, latest) >= 0) results.pass("api-currency", `${resolved} is npm latest`);
  else {
    const crossesMajor = resolved.split(".")[0] !== latest.split(".")[0];
    results.warn("api-currency", `${resolved} is behind npm latest ${latest}${crossesMajor ? " (advisory: crossing a major is a migration, not a ship-time bump)" : ""}`);
  }

  return { data: { policy, floor, resolved, range, latest, publication, features } };
}
