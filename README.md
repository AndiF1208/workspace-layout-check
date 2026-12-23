# workspace-layout-check

[![CI](https://github.com/AndiF1208/workspace-layout-check/actions/workflows/ci.yml/badge.svg)](https://github.com/AndiF1208/workspace-layout-check/actions/workflows/ci.yml)

**A folder structure linter for developers who keep many projects in one folder or work from a monorepo root.** You list the top-level folders you want in a JSON file, and this zero-dependency Node.js CLI reports anything that breaks the layout: unexpected root entries, missing folders, symlinks, loose files, and project names that don't match your naming rule. It checks only the top level and one level below, and it works for any programming language because it reads names, not code.

```bash
npx github:AndiF1208/workspace-layout-check#v1.0.0 --root ~/code
```

It needs a `workspace-layout.json` first, see [Configuration](#configuration). Run it by hand, from a cron job, or in CI so a shared projects folder (`~/Developer`, `~/code`, a monorepo root, a NAS share) stays tidy without anyone policing it.

```text
$ workspace-layout-check --root ~/code
FAIL /home/you/code (4 violations)
  UNEXPECTED_ROOT_ENTRY  notes.txt  - entry is not one of the declared roots
  NAME_INVALID  apps/My App  - directory name does not match ^[a-z0-9]+(?:_[a-z0-9]+)*$
  SYMLINK_FORBIDDEN  apps/shortcut  - use the physical original path instead of a link
  LOOSE_FILE  tools/todo.md  - move the file into a named directory or add it to allowFiles
```

## Features

- **Declared roots only.** Every top-level entry must be a declared root. Each declared root must exist as a real directory, not a symlink or a file.
- **No symlinks inside checked roots.** Organizational links make the same project reachable under two paths. That confuses tools, backups and search, so the check forbids them.
- **No loose files.** Files directly inside a checked root are violations unless you allow them by name (`README.md`, `.gitignore`, …).
- **Naming rules.** An optional regular expression per root, for example lowercase `snake_case` project folders or real domain names for website folders. `allowNames` lets existing exceptions through until you rename them.
- **Read-only.** It never moves, renames or deletes anything.
- **Zero dependencies.** One file, Node.js 18 or newer, no `npm install`.
- **CI friendly.** Exit code `0` on pass, `1` on violations, `2` on a usage, config or I/O error. `--json` prints a machine-readable report.

## Install

No package install is needed. Use the `npx` line above, pinned to the `#v1.0.0` release, or clone that release and run the single file:

```bash
git clone --branch v1.0.0 https://github.com/AndiF1208/workspace-layout-check.git
node workspace-layout-check/workspace-layout-check.mjs --root ~/code
```

## Usage

```text
workspace-layout-check [--root DIR] [--config FILE] [--json]

  --root DIR     folder to audit (default: current directory)
  --config FILE  layout config (default: DIR/workspace-layout.json)
  --json         print the full report as JSON

Exit codes: 0 PASS, 1 FAIL (violations found),
            2 usage, config or I/O error.
```

## Configuration

Put a `workspace-layout.json` in the folder you want to audit, or pass `--config`. The config must be a regular file, not a symlink. Start from [`workspace-layout.example.json`](workspace-layout.example.json):

```json
{
  "ignore": [".DS_Store", "workspace-layout.json"],
  "roots": {
    "apps": {
      "namePattern": "^[a-z0-9]+(?:_[a-z0-9]+)*$",
      "allowNames": ["LegacyApp"]
    },
    "websites": {
      "namePattern": "^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$",
      "allowFiles": ["README.md"]
    },
    "tools": { "allowFiles": [".gitignore", "README.md"] },
    "scripts": {},
    "secrets": null
  }
}
```

| Key | Meaning |
| --- | --- |
| `ignore` | Names skipped at the top level and directly inside checked roots. Default: `[".DS_Store"]`. Add the config file's own name if it lives in the audited folder. A declared root stays required and checked even if its name is also in `ignore`. |
| `roots` | The only allowed top-level entries. Each must be a physical directory. |
| `roots.<name>: null` | The root must exist. Its contents are not checked. |
| `roots.<name>: {}` | Its contents are checked: subfolders allowed, no files, no symlinks. |
| `allowFiles` | File names allowed directly inside that root. |
| `namePattern` | JavaScript regular expression (`u` flag) tested against subfolder names that appear in neither `ignore` nor `allowNames`. Use `^` and `$` to match the whole name. |
| `allowNames` | Subfolder names accepted even if they don't match `namePattern`. |

Unknown keys are rejected, so a typo such as `namePatern` fails with exit code `2` instead of silently disabling a check. Names are matched exactly as the file system lists them, so on a case-insensitive volume a folder named `Apps` does not satisfy a declared `apps`.

## Violation codes

| Code | Meaning |
| --- | --- |
| `UNEXPECTED_ROOT_ENTRY` | A top-level entry that is not a declared root. |
| `MISSING_ROOT` | A declared root does not exist. |
| `ROOT_NOT_PHYSICAL_DIRECTORY` | The audited folder is missing, or it or a declared root is a symlink or a file. |
| `SYMLINK_FORBIDDEN` | A symlink inside a checked root. |
| `LOOSE_FILE` | A file inside a checked root that is not in `allowFiles`. |
| `NAME_INVALID` | A subfolder whose name fails `namePattern` and is not in `allowNames`. |
| `UNREADABLE_ENTRY` | An entry whose name is not valid UTF-8, or that disappeared during the audit. |

JSON output (`--json`):

```json
{
  "schema": "workspace-layout-check/1",
  "root": "/home/you/code",
  "status": "FAIL",
  "violations": [
    { "code": "LOOSE_FILE", "path": "tools/todo.md", "detail": "move the file into a named directory or add it to allowFiles" }
  ]
}
```

## Use in CI

```yaml
# .github/workflows/layout.yml
on: [push, pull_request]
jobs:
  layout:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npx --yes github:AndiF1208/workspace-layout-check#v1.0.0 --root .
```

This needs a committed `workspace-layout.json` at the repository root. A checkout also contains `.git` (and often `.github`), so declare them as roots with `null` or add them to `ignore`.

## Limits

- Only the audited folder and the direct contents of each checked root are inspected; it does not recurse.
- It audits a tree that is not being changed at the same time. A folder swapped for a symlink in the middle of a run can be missed.
- `namePattern` is a JavaScript regular expression from your own config. Treat the config as trusted code: a badly written pattern can be slow. `allowNames` is checked before the pattern.
- A path that starts with `-` is passed as `./-name`.
- On Windows, `..` segments are resolved by the system before the check.
- The config is read through a handle checked against the original regular file. Write it as UTF-8 and keep its contents stable during the audit.
- Paths and names are expected to be UTF-8. Names that are not valid UTF-8 are reported as `UNREADABLE_ENTRY`, but two such names can look the same in the report.
- Root names in the config are checked against the common Windows rules (reserved characters, device names, trailing dot or space). Not every Unicode control character is rejected.
- Errors detected before report output leave stdout empty. An output error may leave a partial report.

## FAQ

### How do I enforce a folder structure, locally or in CI?
List the top-level folders you want in a `workspace-layout.json` and run `workspace-layout-check` on that directory. It lists every deviation and exits with code `1`, which fails a scheduled check or a [CI job](#use-in-ci).

### Is there a language-agnostic linter for directory structures?
Yes, this one: it checks the folder *around* your projects for stray files, missing folders, symlinks and badly named project folders. ESLint checks code, and ls-lint checks file and directory names against naming rules.

### How do I enforce a folder naming convention?
Set `namePattern` for the root that holds the folders. For example, `^[a-z0-9]+(?:_[a-z0-9]+)*$` accepts `my_app` and reports `My App`.

### How do I handle exceptions and existing folders that break the rule?
Add the folder's exact name to `allowNames` for that root. New folders still have to follow `namePattern`.

### How do I find symlinks and stray files in a folder?
Declare the folder as a root with `{}`, and every symlink and file directly inside it is reported unless its name is in `ignore`. Symlinks count as violations because they make one project reachable under two paths. If a root may contain links, set it to `null` and its contents are not checked.

### How do I keep one layout across many projects or a monorepo?
Keep one config file and pass it with `--config`, running the check once per project folder with a different `--root`. For a monorepo, one `workspace-layout.json` at the repository root is enough.

### Does it change or delete files?
No. It reads the config file and directory listings (`readdir`, `lstat`) and prints a report. Nothing is written.

### Does it scan recursively?
No. It checks the audited folder and the direct contents of each checked root. That keeps it fast on large workspaces and leaves each project's inner layout to the project itself.

### Does it work on macOS, Linux and Windows?
It uses only Node.js built-ins and runs anywhere Node.js 18+ runs. Creating symlinks on Windows may need extra permissions, but detecting them does not.

### Can I use it as a library?
Yes: `import { auditWorkspace, parseConfig } from "./workspace-layout-check.mjs"`. `await auditWorkspace(root, parseConfig(JSON.parse(text)))` resolves to the same report object that `--json` prints.

## Development

```bash
npm test   # node --test, no dependencies
```

## License

[MIT](LICENSE)
