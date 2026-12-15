# workspace-layout-check

**A zero-dependency Node.js CLI that checks a developer workspace folder against a declared layout.** You list the top-level folders you want in a JSON file. It reports anything that breaks the layout: unexpected root entries, missing folders, symlinks, loose files, and project names that don't match your naming rule.

Run it by hand, from a cron job, or in CI so a shared projects folder (`~/Developer`, `~/code`, a monorepo root, a NAS share) stays tidy without anyone policing it.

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
- **CI friendly.** Exit code `0` on pass, `1` on violations, `2` on a usage, config or I/O error (then no report is printed). `--json` prints a machine-readable report.

## Install

No package install is needed. Pick one:

```bash
# run straight from GitHub
npx github:AndiF1208/workspace-layout-check --root ~/code

# or clone and run the single file
git clone https://github.com/AndiF1208/workspace-layout-check.git
node workspace-layout-check/workspace-layout-check.mjs --root ~/code
```

## Usage

```text
workspace-layout-check [--root DIR] [--config FILE] [--json]

  --root DIR     folder to audit (default: current directory)
  --config FILE  layout config (default: DIR/workspace-layout.json)
  --json         print the full report as JSON

Exit codes: 0 PASS, 1 FAIL (violations found),
            2 usage, config or I/O error (no report is printed).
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
| `namePattern` | Regular expression every subfolder name must match. |
| `allowNames` | Subfolder names accepted even if they don't match `namePattern`. |

Unknown keys are rejected, so a typo such as `namePatern` fails with exit code `2` instead of silently disabling a check. Names are matched exactly as the file system lists them, so on a case-insensitive volume a folder named `Apps` does not satisfy a declared `apps`.

## Violation codes

| Code | Meaning |
| --- | --- |
| `UNEXPECTED_ROOT_ENTRY` | A top-level entry that is not a declared root. |
| `MISSING_ROOT` | A declared root does not exist. |
| `ROOT_NOT_PHYSICAL_DIRECTORY` | The audited folder or a declared root is a symlink or a file. |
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
      - run: npx --yes github:AndiF1208/workspace-layout-check --root .
```

This needs a committed `workspace-layout.json` at the repository root. A checkout also contains `.git` (and often `.github`), so declare them as roots with `null` or add them to `ignore`.

## Limits

- Only the audited folder and the direct contents of each checked root are inspected; it does not recurse.
- It audits a tree that is not being changed at the same time. A folder swapped for a symlink in the middle of a run can be missed.
- `namePattern` is a JavaScript regular expression from your own config. Treat the config as trusted code: a badly written pattern can be slow. `allowNames` is checked before the pattern.
- A path that starts with `-` is passed as `./-name`.
- Pass `--root` without a trailing `/` or `/.`. With those spellings the operating system follows a symlinked root before the check sees it. On Windows, `..` segments are resolved by the system before the check.
- The config is checked to be a regular file and then read. Like the tree, it is assumed not to be replaced during the run. Write it as UTF-8.
- Paths and names are expected to be UTF-8. Names that are not valid UTF-8 are reported as `UNREADABLE_ENTRY`, but two such names can look the same in the report. A leading byte-order mark (U+FEFF) in a name is not told apart from the name without it.
- Root names in the config are checked against the common Windows rules (reserved characters, device names, trailing dot or space). Not every Unicode control character is rejected.
- If the output pipe closes early (for example `| head`), the exit code is not guaranteed to be `2`.

## FAQ

### How do I enforce a folder structure in my projects directory?
Write a `workspace-layout.json` that lists the top-level folders you want. Then run `workspace-layout-check` on that directory. It exits with code `1` and lists every deviation, so it can fail a CI job or a scheduled check.

### How is this different from a linter like ESLint or ls-lint?
Linters check code or file names inside one project. `workspace-layout-check` checks the folder *around* your projects. It finds stray files, missing folders, symlinks and badly named project folders in a workspace root or monorepo root.

### Why are symlinks treated as violations?
A symlinked folder makes one project reachable under two paths. Tools then index it twice, backups may follow or skip it, and scripts can write to the wrong place. The check pushes you to keep one physical path per project. If a root may contain links, set it to `null` and its contents are not checked.

### Does it change or delete files?
No. It reads the config file and directory listings (`readdir`, `lstat`) and prints a report. Nothing is written.

### Does it scan recursively?
No. It checks the audited folder and the direct contents of each declared root. That keeps it fast on large workspaces and leaves each project's inner layout to the project itself.

### Does it work on macOS, Linux and Windows?
It uses only Node.js built-ins and runs anywhere Node.js 18+ runs. Creating symlinks on Windows may need extra permissions, but detecting them does not.

### How do I allow an existing folder that breaks the naming rule?
Add its exact name to `allowNames` for that root. New folders still have to follow `namePattern`.

### Can I use it as a library?
Yes: `import { auditWorkspace, parseConfig } from "./workspace-layout-check.mjs"`. `auditWorkspace(root, parseConfig(json))` returns the same report object that `--json` prints.

## Development

```bash
npm test   # node --test, no dependencies
```

## License

[MIT](LICENSE)
