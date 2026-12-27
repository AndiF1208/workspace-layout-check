#!/usr/bin/env node
// workspace-layout-check: audit a folder against a declared layout (JSON config).
// Zero dependencies. Node.js >= 18.
import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCHEMA = "workspace-layout-check/1";
const CONFIG_NAME = "workspace-layout.json";
const CONFIG_KEYS = new Set(["ignore", "roots"]);
const RULE_KEYS = new Set(["allowFiles", "allowNames", "namePattern"]);
// One portable path component: no separators, control or Windows-reserved characters,
// no trailing dot or space (this also excludes "." and ".."), no Windows device names.
const INVALID_ROOT_NAME = /[\/\\<>:"|?*\u0000-\u001f]|[. ]$|^$|^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\..*)?$/iu;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const USAGE = `Usage: workspace-layout-check [--root DIR] [--config FILE] [--json]

  --root DIR     folder to audit (default: current directory)
  --config FILE  layout config (default: DIR/${CONFIG_NAME})
  --json         print the full report as JSON

Exit codes: 0 PASS, 1 FAIL (violations found),
            2 usage, config or I/O error.`;

function violation(code, relativePath, detail) {
  return { code, path: relativePath, detail };
}

async function identity(target) {
  try { return await lstat(target); }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

// Read names as raw bytes: a name that is not valid UTF-8 is reported, never decoded lossily,
// so it cannot collide with a real name or be skipped by an ignore entry.
async function entries(target) {
  const valid = [];
  const invalid = [];
  for (const raw of await readdir(target, { encoding: "buffer" })) {
    try { valid.push(UTF8.decode(raw)); }
    catch { invalid.push(raw.toString("utf8")); }
  }
  const byName = (left, right) => left.localeCompare(right, "en");
  return { valid: valid.sort(byName), invalid: invalid.sort(byName) };
}

function undecodable(relativePath) {
  return violation("UNREADABLE_ENTRY", relativePath, "entry name is not valid UTF-8; rename it");
}

function stringList(value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(`${where} must be an array of strings`);
  }
  return value;
}

function rejectUnknownKeys(object, allowed, where) {
  const unknown = Object.keys(object).filter((key) => !allowed.has(key));
  if (unknown.length) throw new TypeError(`${where} has unknown key(s): ${unknown.join(", ")}`);
}

// Validate the config once, so the audit itself never meets a malformed rule.
function parseConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("config must be a JSON object");
  rejectUnknownKeys(raw, CONFIG_KEYS, "config");
  if (!raw.roots || typeof raw.roots !== "object" || Array.isArray(raw.roots)) {
    throw new TypeError("config.roots must be an object mapping root names to a rule or null");
  }
  const ignore = new Set(raw.ignore === undefined ? [".DS_Store"] : stringList(raw.ignore, "config.ignore"));
  const roots = new Map();
  for (const [name, rule] of Object.entries(raw.roots)) {
    if (INVALID_ROOT_NAME.test(name)) throw new TypeError(`invalid root name: ${JSON.stringify(name)}`);
    if (rule === null) { roots.set(name, null); continue; }
    if (typeof rule !== "object" || Array.isArray(rule)) throw new TypeError(`roots.${name} must be an object or null`);
    rejectUnknownKeys(rule, RULE_KEYS, `roots.${name}`);
    let namePattern = null;
    if (rule.namePattern !== undefined) {
      if (typeof rule.namePattern !== "string") throw new TypeError(`roots.${name}.namePattern must be a string`);
      try { namePattern = new RegExp(rule.namePattern, "u"); }
      catch (error) { throw new TypeError(`roots.${name}.namePattern is not a valid regular expression: ${error.message}`); }
    }
    roots.set(name, {
      allowFiles: new Set(stringList(rule.allowFiles, `roots.${name}.allowFiles`)),
      allowNames: new Set(stringList(rule.allowNames, `roots.${name}.allowNames`)),
      namePattern,
    });
  }
  return { ignore, roots };
}

async function loadConfig(file) {
  let observed;
  try { observed = await lstat(file, { bigint: true }); }
  catch (error) { throw new TypeError(`cannot read config ${file}: ${error.code || error.message}`); }
  if (!observed.isFile()) throw new TypeError(`config ${file} must be a regular file, not a symlink or special file`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  let raw;
  try {
    handle = await open(file, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== observed.dev || opened.ino !== observed.ino) {
      throw new TypeError("config changed before it could be read");
    }
    raw = JSON.parse(await handle.readFile("utf8"));
  }
  // Never echo parse details: they can quote the file's contents.
  catch (error) { throw new TypeError(`invalid config ${file}: ${error instanceof SyntaxError ? "not valid JSON" : error.code || error.message}`); }
  finally { await handle?.close(); }
  try { return parseConfig(raw); }
  catch (error) { throw new TypeError(`invalid config ${file}: ${error.message}`); }
}

// The audited folder itself must be a real directory. Check the path exactly as given, before any
// normalization (path.resolve would turn "missing/.." into an existing folder), then use its real path.
async function physicalRoot(root) {
  const top = await identity(root);
  if (!top?.isDirectory()) return null;
  if (process.platform !== "win32") {
    // A terminal slash or "/." can make lstat follow the final symlink.
    let end = root.length;
    while (root.endsWith("/", end) || root.endsWith("/.", end)) end = root.lastIndexOf("/", end - 1);
    const namedRoot = root.slice(0, end);
    if (namedRoot && namedRoot !== root && !(await identity(namedRoot))?.isDirectory()) return null;
  }
  return realpath(root);
}

function makeReport(absoluteRoot, violations) {
  return { schema: SCHEMA, root: absoluteRoot, status: violations.length === 0 ? "PASS" : "FAIL", violations };
}

function rootFailure(absoluteRoot) {
  return makeReport(absoluteRoot, [violation("ROOT_NOT_PHYSICAL_DIRECTORY", ".", "the audited root must be a physical directory")]);
}

async function auditRootChildren(root, name, rule, ignore, violations) {
  const listing = await entries(path.join(root, name));
  for (const child of listing.invalid) violations.push(undecodable(`${name}/${child}`));
  for (const child of listing.valid) {
    if (ignore.has(child)) continue;
    const relativePath = `${name}/${child}`;
    const observed = await identity(path.join(root, relativePath));
    if (!observed) {
      violations.push(violation("UNREADABLE_ENTRY", relativePath, "entry was removed during the audit"));
    } else if (observed.isSymbolicLink()) {
      violations.push(violation("SYMLINK_FORBIDDEN", relativePath, "use the physical original path instead of a link"));
    } else if (observed.isDirectory()) {
      if (rule.namePattern && !rule.allowNames.has(child) && !rule.namePattern.test(child)) {
        violations.push(violation("NAME_INVALID", relativePath, `directory name does not match ${rule.namePattern.source}`));
      }
    } else if (!rule.allowFiles.has(child)) {
      violations.push(violation("LOOSE_FILE", relativePath, "move the file into a named directory or add it to allowFiles"));
    }
  }
}

async function auditWorkspace(root, config) {
  const absoluteRoot = await physicalRoot(root);
  if (!absoluteRoot) return rootFailure(path.resolve(root));

  const violations = [];
  // Exact names from the listing: on case-insensitive volumes "Apps" must not satisfy a declared "apps".
  const listing = await entries(absoluteRoot);
  for (const name of listing.invalid) violations.push(undecodable(name));
  const listed = new Set(listing.valid);
  for (const name of listed) {
    if (!config.ignore.has(name) && !config.roots.has(name)) {
      violations.push(violation("UNEXPECTED_ROOT_ENTRY", name, "entry is not one of the declared roots"));
    }
  }

  for (const [name, rule] of config.roots) {
    const observed = listed.has(name) ? await identity(path.join(absoluteRoot, name)) : null;
    if (!observed) {
      violations.push(violation("MISSING_ROOT", name, "declared root directory is absent"));
    } else if (observed.isSymbolicLink() || !observed.isDirectory()) {
      violations.push(violation("ROOT_NOT_PHYSICAL_DIRECTORY", name, "declared roots must be physical directories, not links or files"));
    } else if (rule) {
      await auditRootChildren(absoluteRoot, name, rule, config.ignore, violations);
    }
  }
  return makeReport(absoluteRoot, violations);
}

function parseArguments(argv) {
  const options = { root: process.cwd(), config: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if ((argument === "--root" || argument === "--config") && value && !value.startsWith("-")) {
      options[argument.slice(2)] = value;
      index += 1;
    } else throw new TypeError(`unknown argument or missing value: ${argument} (write a path starting with "-" as ./-name)`);
  }
  return options;
}

// File names are untrusted: escape backslashes, control, bidi-control and line-separator characters so a
// name cannot break lines or send terminal controls. --json skips the backslashes and newlines JSON wrote itself.
function printable(text) {
  return String(text).replace(/[\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) => (character === "\\" ? "\\\\" : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

function formatText(report) {
  const count = report.violations.length;
  const lines = [`${report.status} ${printable(report.root)} (${count} violation${count === 1 ? "" : "s"})`];
  for (const item of report.violations) lines.push(`  ${item.code}  ${printable(item.path)}  - ${printable(item.detail)}`);
  return `${lines.join("\n")}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try { options = parseArguments(argv); }
  catch (error) {
    process.stderr.write(`${printable(error.message)}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const absoluteRoot = await physicalRoot(options.root);
    const report = absoluteRoot
      ? await auditWorkspace(absoluteRoot, await loadConfig(options.config ?? path.join(absoluteRoot, CONFIG_NAME)))
      : rootFailure(path.resolve(options.root));
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2).replace(/[^\\\n]+/g, printable)}\n` : formatText(report));
    return report.status === "PASS" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${printable(error.message)}\n`);
    return 2;
  }
}

// Compare real paths on both sides: npm/npx start the CLI through a bin symlink, and with
// --preserve-symlinks-main the module URL keeps that link. An unresolvable entry path means "imported".
function startedAsCli() {
  try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); }
  catch { return false; }
}

if (startedAsCli()) {
  let outputFailed = false;
  process.stdout.on("error", () => {
    outputFailed = true;
    process.exitCode = 2;
  });
  main().then((code) => { process.exitCode = outputFailed ? 2 : code; });
}

export { auditWorkspace, loadConfig, main, parseConfig };
