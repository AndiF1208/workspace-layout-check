#!/usr/bin/env node
// workspace-layout-check: audit a folder against a declared layout (JSON config).
// Zero dependencies. Node.js >= 18.
import { realpathSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCHEMA = "workspace-layout-check/1";
const CONFIG_NAME = "workspace-layout.json";
const CONFIG_KEYS = new Set(["ignore", "roots"]);
const RULE_KEYS = new Set(["allowFiles", "allowNames", "namePattern"]);
// One portable path component: no separators, NUL, Windows-reserved characters or dot names.
const INVALID_ROOT_NAME = /[\/\\\0<>:"|?*]|^\.{1,2}$|^$/;
const USAGE = `Usage: workspace-layout-check [--root DIR] [--config FILE] [--json]

  --root DIR     folder to audit (default: current directory)
  --config FILE  layout config (default: DIR/${CONFIG_NAME})
  --json         print the full report as JSON

Exit codes: 0 PASS, 1 FAIL (violations found), 2 usage or config error.`;

function violation(code, relativePath, detail) {
  return { code, path: relativePath, detail };
}

async function identity(target) {
  try { return await lstat(target); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function entries(target) {
  return (await readdir(target)).sort((left, right) => left.localeCompare(right, "en"));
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
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) { throw new TypeError(`cannot read config ${file}: ${error.code || error.message}`); }
  try { return parseConfig(JSON.parse(text)); }
  catch (error) { throw new TypeError(`invalid config ${file}: ${error.message}`); }
}

// The audited folder itself must be a real directory, checked before anything inside it is read.
async function rootIsPhysicalDirectory(absoluteRoot) {
  const top = await identity(absoluteRoot);
  return Boolean(top && !top.isSymbolicLink() && top.isDirectory());
}

function makeReport(absoluteRoot, violations) {
  return { schema: SCHEMA, root: absoluteRoot, status: violations.length === 0 ? "PASS" : "FAIL", violations };
}

function rootFailure(absoluteRoot) {
  return makeReport(absoluteRoot, [violation("ROOT_NOT_PHYSICAL_DIRECTORY", ".", "the audited root must be a physical directory")]);
}

async function auditRootChildren(root, name, rule, ignore, violations) {
  for (const child of await entries(path.join(root, name))) {
    if (ignore.has(child)) continue;
    const relativePath = `${name}/${child}`;
    const observed = await identity(path.join(root, relativePath));
    if (!observed) {
      violations.push(violation("UNREADABLE_ENTRY", relativePath, "listed entry cannot be opened by name (undecodable name or removed during the audit)"));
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
  const absoluteRoot = path.resolve(root);
  if (!await rootIsPhysicalDirectory(absoluteRoot)) return rootFailure(absoluteRoot);

  const violations = [];
  // Exact names from the listing: on case-insensitive volumes "Apps" must not satisfy a declared "apps".
  const listed = new Set(await entries(absoluteRoot));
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

// File names are untrusted: escape control characters so they cannot break lines or drive the terminal.
function printable(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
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
    const absoluteRoot = path.resolve(options.root);
    const report = await rootIsPhysicalDirectory(absoluteRoot)
      ? await auditWorkspace(absoluteRoot, await loadConfig(options.config ?? path.join(absoluteRoot, CONFIG_NAME)))
      : rootFailure(absoluteRoot);
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
    return report.status === "PASS" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${printable(error.message)}\n`);
    return 2;
  }
}

// realpath: npm/npx start the CLI through a bin symlink. An unresolvable entry path means "imported".
function startedAsCli() {
  try { return Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); }
  catch { return false; }
}

if (startedAsCli()) {
  main().then((code) => { process.exitCode = code; });
}

export { auditWorkspace, loadConfig, main, parseConfig };
