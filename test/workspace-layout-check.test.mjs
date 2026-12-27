import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { auditWorkspace, parseConfig } from "../workspace-layout-check.mjs";

const example = parseConfig(JSON.parse(await readFile(new URL("../workspace-layout.example.json", import.meta.url), "utf8")));

async function tree(layout) {
  const root = await mkdtemp(path.join(tmpdir(), "wlc-"));
  for (const [relative, kind] of Object.entries(layout)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    if (kind === "dir") await mkdir(target, { recursive: true });
    else if (kind.startsWith("link:")) await symlink(path.join(root, kind.slice(5)), target);
    else await writeFile(target, kind);
  }
  return root;
}

const clean = {
  "apps/budget_tracker": "dir",
  "apps/LegacyApp": "dir",
  "websites/example.com": "dir",
  "websites/README.md": "x",
  "tools/linter": "dir",
  "tools/.gitignore": "x",
  "scripts/backup": "dir",
  "secrets/anything-goes.txt": "x",
  "workspace-layout.json": "{}",
  ".DS_Store": "x",
};

test("a tree that matches the layout passes", async (t) => {
  const root = await tree(clean);
  t.after(() => rm(root, { recursive: true, force: true }));
  const report = await auditWorkspace(root, example);
  assert.equal(report.status, "PASS");
  assert.deepEqual(report.violations, []);
});

test("every violation kind is reported with its path", async (t) => {
  const root = await tree({
    ...clean,
    "notes.txt": "x",
    "apps/My App": "dir",
    "apps/shortcut": "link:tools/linter",
    "websites/example-site.com": "dir",
    "websites/example.com-site": "dir",
    "tools/todo.md": "x",
    "scripts/run.sh": "x",
    "secrets/nested": "dir",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  await rm(path.join(root, "secrets"), { recursive: true });
  await writeFile(path.join(root, "secrets"), "not a directory");
  await rm(path.join(root, "scripts/backup"), { recursive: true });
  const report = await auditWorkspace(root, example);
  assert.equal(report.status, "FAIL");
  assert.deepEqual(report.violations.map(({ code, path: p }) => `${code} ${p}`), [
    "UNEXPECTED_ROOT_ENTRY notes.txt",
    "NAME_INVALID apps/My App",
    "SYMLINK_FORBIDDEN apps/shortcut",
    "NAME_INVALID websites/example.com-site",
    "LOOSE_FILE tools/todo.md",
    "LOOSE_FILE scripts/run.sh",
    "ROOT_NOT_PHYSICAL_DIRECTORY secrets",
  ]);
});

test("a missing root and a symlinked root fail", async (t) => {
  const root = await tree({ "apps/a": "dir", "real_tools": "dir", "tools": "link:real_tools", "websites": "dir", "scripts": "dir" });
  t.after(() => rm(root, { recursive: true, force: true }));
  const codes = (await auditWorkspace(root, example)).violations.map(({ code, path: p }) => `${code} ${p}`);
  assert.deepEqual(codes, [
    "UNEXPECTED_ROOT_ENTRY real_tools",
    "ROOT_NOT_PHYSICAL_DIRECTORY tools",
    "MISSING_ROOT secrets",
  ]);
});

test("a POSIX root suffix does not make a symlink physical", { skip: process.platform === "win32" }, async (t) => {
  const root = await tree({ real: "dir", link: "link:real" });
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = parseConfig({ roots: {} });
  for (const suffix of ["/", "/.", "/./", "/".repeat(400), "/.".repeat(200)]) {
    const report = await auditWorkspace(path.join(root, "link") + suffix, config);
    assert.equal(report.violations[0]?.code, "ROOT_NOT_PHYSICAL_DIRECTORY");
  }
});

test("invalid configs are rejected before any audit", () => {
  assert.throws(() => parseConfig({}), /config.roots/);
  assert.throws(() => parseConfig({ roots: { "a/b": null } }), /invalid root name/);
  assert.throws(() => parseConfig({ roots: { a: { namePattern: "(" } } }), /not a valid regular expression/);
  assert.throws(() => parseConfig({ roots: { a: { allowFiles: "x" } } }), /array of strings/);
});

test("unknown keys and non-portable root names are rejected", () => {
  assert.throws(() => parseConfig({ roots: { a: { namePatern: "x" } } }), /unknown key\(s\): namePatern/);
  assert.throws(() => parseConfig({ roots: {}, rule: 1 }), /unknown key\(s\): rule/);
  for (const name of ["a\\b", "a:b", "nul\0", "x\u0001", ".", "..", "", "a.", "a ", "NUL.txt", "com1", "lpt\u00b9"]) assert.throws(() => parseConfig({ roots: { [name]: null } }), /invalid root name/);
});

test("a declared root must match the listed name exactly", async (t) => {
  const root = await tree({ "Apps/x": "dir" });
  t.after(() => rm(root, { recursive: true, force: true }));
  const codes = (await auditWorkspace(root, parseConfig({ roots: { apps: null } }))).violations.map(({ code, path: p }) => `${code} ${p}`);
  assert.deepEqual(codes, ["UNEXPECTED_ROOT_ENTRY Apps", "MISSING_ROOT apps"]);
});

test("an ignore rule preserves a leading BOM in a filename", async (t) => {
  const root = await tree({ "tools/\ufeffloose.txt": "x" });
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = parseConfig({ ignore: ["loose.txt"], roots: { tools: {} } });
  const { violations } = await auditWorkspace(root, config);
  assert.deepEqual(violations.map(({ code, path }) => [code, path]), [["LOOSE_FILE", "tools/\ufeffloose.txt"]]);
});

// CLI: run the real executable as a subprocess.
const cli = fileURLToPath(new URL("../workspace-layout-check.mjs", import.meta.url));
function run(args, cwd) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

test("CLI exit codes, JSON, argument and config errors", async (t) => {
  const root = await tree(clean);
  const examplePath = fileURLToPath(new URL("../workspace-layout.example.json", import.meta.url));
  await writeFile(path.join(root, "workspace-layout.json"), await readFile(examplePath));
  t.after(() => rm(root, { recursive: true, force: true }));

  let result = run(["--root", root]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^PASS /);

  if (process.platform !== "win32") {
    await writeFile(path.join(root, "tools", "line\nbreak\u009b.md"), "x");
    result = run(["--root", root, "--json"]);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /\u009b/);
    assert.equal(JSON.parse(result.stdout).violations[0].path, "tools/line\nbreak\u009b.md");
    result = run(["--root", root]);
    assert.match(result.stdout, /tools\/line\\u000abreak\\u009b\.md/);
  }
  result = run(["--bo\u202egus\\u000a"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--bo\\u202egus\\\\u000a/);

  assert.equal(run(["--config", "--json"]).status, 2);
  assert.equal(run(["--bogus"]).status, 2);
  assert.equal(run(["--help"]).status, 0);
  assert.equal(run(["--root", root, "--config", path.join(root, "missing.json")]).status, 2);
  await writeFile(path.join(root, "bad.json"), "{\"roots\": {\"a\": {\"namePatern\": \"x\"}}}");
  result = run(["--root", root, "--config", path.join(root, "bad.json")]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown key/);

  await writeFile(path.join(root, "broken.json"), "CONFIG-BODY-MARKER {");
  result = run(["--root", root, "--config", path.join(root, "broken.json")]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not valid JSON/);
  assert.doesNotMatch(result.stderr, /CONFIG-BODY-MARKER/);

  await rm(path.join(root, "workspace-layout.json"));
  await symlink(examplePath, path.join(root, "workspace-layout.json"));
  result = run(["--root", root]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /must be a regular file/);
});

test("names that are not valid UTF-8 are reported, not decoded", async (t) => {
  const root = await tree({ "tools/ok": "dir" });
  t.after(() => rm(root, { recursive: true, force: true }));
  try { await writeFile(Buffer.concat([Buffer.from(path.join(root, "tools") + path.sep), Buffer.from([0x62, 0xff])]), "x"); }
  catch { t.skip("this file system rejects invalid UTF-8 names"); return; }
  await writeFile(path.join(root, "tools", "b\ufffd"), "x");
  const config = parseConfig({ ignore: ["b\ufffd"], roots: { tools: {} } });
  const codes = (await auditWorkspace(root, config)).violations.map(({ code }) => code);
  assert.deepEqual(codes, ["UNREADABLE_ENTRY"]);
});

test("CLI reports an invalid audit root the same way with or without a config", async (t) => {
  const dir = await tree({ "file.txt": "x", "real": "dir", "link": "link:real" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const targets = ["file.txt", "link", "missing", "file.txt/x"];
  if (process.platform !== "win32") targets.push("missing/.."); // Windows resolves ".." before lookup.
  for (const target of targets) {
    for (const extra of [[], ["--config", "/nonexistent.json"]]) {
      const result = run(["--root", dir + path.sep + target, "--json", ...extra]); // raw: path.join would drop "missing/.."
      assert.equal(result.status, 1, `${target} ${extra}`);
      assert.equal(JSON.parse(result.stdout).violations[0].code, "ROOT_NOT_PHYSICAL_DIRECTORY");
    }
  }
});

test("CLI starts through a symlinked bin and stays silent when imported", async (t) => {
  const dir = await tree(clean);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(cli, path.join(dir, "bin-link.mjs"));
  for (const flags of [[], ["--preserve-symlinks-main"]]) {
    const viaLink = spawnSync(process.execPath, [...flags, path.join(dir, "bin-link.mjs"), "--help"], { encoding: "utf8" });
    assert.equal(viaLink.status, 0);
    assert.match(viaLink.stdout, /^Usage:/);
  }
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(cli).href)})`], { encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
});
