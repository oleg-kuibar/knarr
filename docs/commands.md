# Commands

## The `--json` contract

Every command prints exactly one JSON document on stdout under `--json`, including when there is nothing to do and when a confirmation is declined. Watch modes (`knarr push --watch` and `knarr dev`) print one compact JSON line per push, so their stdout is NDJSON. Every NDJSON line carries an `event` key naming what it reports, `"push"` today, so a reader switches on it instead of guessing from the other keys. Everything else goes to stderr: child-process output from build commands, installs and lifecycle hooks, and every warning and error. Progress lines are dropped. When a command exits non-zero, stdout holds either the one document that reports the failure or nothing at all, never a partial document.

Usage errors are the second case. With `--json`, an unknown flag, a missing or invalid flag value, two flags that contradict each other, an empty or extra argument, an unknown command and a missing command all print nothing on stdout and report on stderr, so the banner and the usage text never land in a pipe. `--version --json` prints `{ version }` and `--help --json` prints `{ usage }`, each the one document for that run.

## When `.knarr/state.json` cannot be read

`.knarr/state.json` is the only record of which packages a project has linked. When Knarr cannot read every link in it, `status`, `list`, `list --history`, `update`, `restore`, `remove` and `remove --all` print no results, report the reason on stderr with the step that fixes it, and exit 1. They do not report zero linked packages, which a script could not tell from a project that has none.

A file is unreadable in four ways: it is not valid JSON or not a valid state file, its `version` is not `"1"` and so a newer Knarr wrote it, it holds entries whose package name and version Knarr cannot resolve, or reading it failed outright, for example on permissions. The error names which one, and Knarr never rewrites such a file, so `add`, `use`, `push` and `reset` stop as well rather than erase links they cannot see. `push` reports that consumer as failed and still pushes the others. Because the package's push then counts as failed, `push --all` skips its workspace dependents and `dev --all` does not cascade to them until the file is fixed.

Under `--json` these commands still print their one document on stdout, with every count at `0` and every list empty, and the exit code is what says the run failed. `doctor` and `explain` are the exceptions: they are the diagnostic commands, so they keep running and report the state of the file itself. `clean` keeps the store entries of every project whose state it cannot read.

## `knarr init`

Set up Knarr in the current project. Interactive — detects your package manager and bundler, and auto-configures where possible. Idempotent, safe to run repeatedly.

```bash
npx knarr init
```

What it does:

1. **Detects package manager** from `package.json#packageManager` or lockfiles (pnpm, bun, yarn, npm) and confirms with you
2. **Adds `.knarr/` to `.gitignore`**
3. **Wires up a `postinstall` restore hook** in `package.json` that re-applies links after installs. It runs the local `.knarr/restore.cjs`, works without a global `knarr`, and is a no-op for teammates without Knarr ([details](faq.md#what-happens-when-i-run-npm-install--pnpm-install))
4. **Creates `.knarr/` state directory** and stores the confirmed package manager
5. **Detects bundler** — if Vite, auto-injects the Knarr Vite plugin into your config. Turbopack, esbuild and Rollup need no config. Webpack and rspack need the Knarr webpack plugin, which you add yourself ([bundler guide](bundlers.md#webpack)).

In library mode, `init` also detects the build command and saves it to `package.json#knarr.buildCmd` when that field is not already configured. `knarr dev` and `knarr push --watch` use that persisted command.

Flags:

| Flag | Description |
|---|---|
| `-y, --yes` | Skip confirmation prompts, use detected defaults |
| `--role <role>` | Project role: `"consumer"` or `"library"`. Any other value exits 1. |

JSON output: `{ packageManager, role, buildCmd, configUpdated, nextSteps, elapsed }`. `nextSteps` includes the bundler config lines Knarr could not add itself.

---

## `knarr use <path>`

Publish a local package directory and link it into the current project in one step.

```bash
cd my-app
npx knarr use ../my-lib
knarr use ../packages/ui-kit
```

`use` reads `<path>/package.json`, infers the package name, publishes that package to the Knarr store, auto-initializes the current consumer if needed, and injects the package into `node_modules/`.

This is the recommended first-run workflow. It is equivalent to:

```bash
cd ../my-lib
knarr publish

cd ../my-app
knarr add my-lib
```

Flags:

| Flag | Description |
|---|---|
| `-y, --yes` | Auto-accept prompts (install missing deps, etc.) |
| `--build <cmd>` | Build command to run before publishing |
| `--skip-build` | Skip build auto-detection before publishing |
| `--no-check` | Skip pre-flight validation checks |

When a local source path is used, Knarr detects the source package's build command and asks before running it. With `--yes` or `--json`, or without a terminal to ask in, the detected build runs without asking. Use `--skip-build` when the package output is already built.

JSON output: same as [`knarr add`](#knarr-add-package).

---

## `knarr publish [dir]`

Publish a package to the local Knarr store (`~/.knarr/store/`).

```bash
knarr publish              # publish current directory
knarr publish ../my-lib    # publish from a path
knarr publish --private    # allow private packages
```

Reads the `files` field from `package.json` to determine what to include (same logic as `npm pack`). Computes a content hash — if nothing changed since the last publish, it skips instantly.

Flags:

| Flag | Description |
|---|---|
| `--private` | Allow publishing packages with `"private": true` in package.json |
| `--no-scripts` | Skip `prepack`/`postpack` lifecycle hooks |
| `-r, --recursive` | Publish all packages in the workspace |
| `--no-check` | Skip pre-flight validation checks |

Included files: exactly what `npm pack` would publish, because npm's own `npm-packlist` resolves them.

- Files matching the `files` field of `package.json`, including its negated entries such as `"!dist/*.map"`
- Always: `package.json`, the root `readme`, `license`, `licence` and `copying` variants, and the `main`, `browser` and `bin` targets
- Never: `.npmrc` at any depth, `node_modules` and lockfiles at the root, `.npmignore` itself, `.git`, `npm-debug.log`, `*.orig`, `.DS_Store` and the rest of npm's exclusions
- `.npmignore` exclusions apply, with `.gitignore` as the fallback when there is no `.npmignore`, at every depth and inside a directory named by `files`
- Symlinks and Windows junctions are not followed, so nothing outside the package directory is published
- Resolvable `workspace:*` and `catalog:` protocol versions get rewritten to real versions in the store copy (source is untouched)
- When `publishConfig.directory` is set, files are read from that subdirectory

Lifecycle hooks run in this order: `preknarr` → `prepack` → [publish] → `postpack` → `postknarr`. The `prepack`/`postpack` hooks are skipped with `--no-scripts`. Default timeout is 30s (override with the `KNARR_HOOK_TIMEOUT` env var, in milliseconds).

JSON output: `{ name, version, fileCount, unchanged, contentHash, buildId, elapsed }`. `unchanged` is `true` when the content hash matched the store, so nothing was written. With `--recursive`: `{ recursive: true, packageCount, published, skipped, failed, elapsed }`, where each value after `recursive` is a count. `skipped` counts packages that were up to date and private packages skipped without `--private` (those with `publishConfig.directory` go to the publisher, which checks the published manifest). A package that fails to publish makes the command exit 1 after printing the document.

A pre-flight error stops the publish before anything is written to the store, and the command exits 1. See [`knarr check`](#knarr-check) for the checks and their severities. `--no-check` skips them.

---

## `knarr add <package>`

Link a package from the store into the current project's `node_modules/`.

```bash
knarr add my-lib
knarr add @scope/my-lib --from ../my-lib   # publish + add in one step
```

Flags:

| Flag | Description |
|---|---|
| `--from <path>` | Path to package source — publishes first, then links |
| `--build <cmd>` | Build command to run before publishing `--from` |
| `--skip-build` | Skip build auto-detection before publishing `--from` |
| `--no-check` | Skip pre-flight validation checks before publishing `--from` |
| `-y, --yes` | Auto-accept prompts (install missing deps without asking; required to install them under `--json`) |

Under the hood:

1. **Auto-initializes** the consumer if `.knarr/state.json` is missing (creates state, adds `.knarr/` to `.gitignore`, wires up `postinstall` hook) — no need to run `knarr init` first
2. Detects your package manager from `package.json#packageManager` or lockfiles
3. Backs up the existing npm-installed version to `.knarr/backups/`
4. Copies files from store into `node_modules/`, after writing a `.knarr-injected` marker file there
5. Creates `.bin/` entries if the package has a `bin` field, skipping with a warning any name already owned by another package
6. Records the link in `.knarr/state.json` and `~/.knarr/consumers.json`
7. **Prompts to install** missing transitive dependencies at the range the package declares, such as `left-pad@^1.0.0` (use `--yes` to auto-install). A dependency that is a local package, either in the store or a member of the library's workspace, is not fetched from the registry; Knarr prints the `knarr add` command that links it instead. A dependency whose range uses a protocol (`workspace:`, `catalog:`, `file:`, `link:`, `npm:`, git or a URL) is not installed; Knarr asks you to install it yourself. After any install, Knarr re-applies the project's other links, because `npm install` removes packages that are not in `package.json`
8. **Auto-injects** the Knarr Vite plugin into your `vite.config.*` or `vitest.config.*` if detected. For Astro and Nuxt it prints the `vite: { plugins: [knarr()] }` edit instead of rewriting their config

The `.knarr-injected` marker is how `remove`, `restore`, `push` and `update` tell a Knarr copy apart from one your package manager installed. Leave it alone. Deleting it makes Knarr treat its own copy as your package manager's and back it up over the original. A reinstall replaces the whole directory and removes the marker with it, which is exactly what Knarr needs to see.

JSON output: `{ package, version, copied, skipped, binLinkCount, elapsed, buildCmd, buildRan, buildSkipped, nextSteps, missingDependencies }`. `buildCmd` is `null` when no build was configured or detected. `missingDependencies` lists each dependency the package needs that the project lacks, as `{ name, range, status }`. `status` is `installed`, `failed` (the install ran and failed), `skipped` (not confirmed), `local` (link it with `knarr add`) or `manual` (its range is not one Knarr installs). Under `--json` Knarr does not prompt, so without `--yes` every installable dependency is `skipped`, and the install command prints on stderr. The package manager's own output goes to stderr too, so stdout stays one JSON document. When Knarr can't rewrite a bundler or Tailwind config, such as a wrapped `next.config`, it leaves the file alone, warns on stderr and lists the manual step first in `nextSteps`.

With `--dry-run`, no build runs, so the entry points a build would create are not checked. When the build is not in the store yet, the preview names the link and lists no consumer files.

---

## `knarr push`

Publish and copy to all consumers that have this package linked.

```bash
knarr push                                      # one-time push
knarr push --all                               # push all workspace packages
knarr push --watch                              # watch mode, auto-detects build command
knarr push --watch --all                       # watch all workspace packages
knarr push --watch --build "npx tsup"           # explicit build command
knarr push --watch --skip-build                 # watch output dirs directly
knarr push --watch --build "tsc" --debounce 500
```

Flags:

| Flag | Description |
|---|---|
| `--watch` | Watch for file changes and auto-push |
| `--all` | Push all workspace packages in dependency order |
| `--build <cmd>` | Build command to run before publishing (watch mode) |
| `--skip-build` | Watch output dirs directly, skip build command detection |
| `--debounce <ms>` | Coalesce delay in milliseconds (default: `500`). A whole number, 0 or more; anything else exits 1. |
| `--cooldown <ms>` | Minimum time between builds in milliseconds (default: `500`). A whole number, 0 or more; anything else exits 1. |
| `--no-scripts` | Skip `prepack`/`postpack` lifecycle hooks |
| `-f, --force` | Force copy all files, bypassing hash comparison |
| `--notify` | Ring terminal bell on push completion (watch mode) |
| `--no-cascade` | Disable cascading rebuilds in `--all` mode (default: cascade enabled) |
| `--no-check` | Skip pre-flight validation checks |

Without `--watch`, it runs once: publish, then copy changed files to all consumers. The summary includes the package version and build ID, consumers updated, failed or skipped consumers, copied/removed/unchanged file counts, bin links, cache invalidations, and elapsed time. With `--json`, the same summary includes per-consumer results:

`{ event: "push", name, version, buildId, noChange, skippedReason, consumerCount, updatedConsumerCount, failedConsumerCount, skippedConsumerCount, copied, removed, skipped, binLinkCount, cacheInvalidationCount, elapsed, consumerResults: [{ consumerPath, status, copied, removed, skipped, binLinkCount, cacheInvalidationCount, reason, error }] }`

`event` is always `"push"`, so a watch-mode reader can tell this line apart from a later kind. `consumerCount` is how many consumers have the package linked. `skippedReason`, `reason`, and `error` are `null` when they don't apply. Without `--watch`, a consumer that fails makes the command exit 1 after printing the summary. A pre-flight error stops the push before the store is written, and the command exits 1. With `--watch`, pre-flight errors are printed and the push runs anyway, so the watcher keeps running. `--no-check` skips the checks. See [`knarr check`](#knarr-check).

With `--all`, `--json` prints one aggregate document instead of a summary per package:

`{ packageCount, pushed, failedPackages, skippedPackages, elapsed, summaries }`

`packageCount` is how many publishable workspace packages were ordered, and `pushed` how many of them succeeded. `failedPackages` and `skippedPackages` are arrays of package names, the skipped ones being those whose dependency failed first. `summaries` holds the push summary of each package that ran, in dependency order. Without `--watch`, a failed package makes the command exit 1 after printing the document.

With `--watch`, each push prints its summary as one compact line, so stdout is NDJSON for as long as the watcher runs. `--all --watch` prints no aggregate document. Each package's push is its own line, so every line is a push summary with `event: "push"`.

With `--watch`, Knarr resolves the build command, runs it once before the initial publish + push, then enters continuous watch mode. If that initial build fails, Knarr skips the initial push so stale output is not published, but the watcher still starts. A failed initial push, from a failing `prepack` or a consumer Knarr can't write to, is reported and the watcher starts too, so the next save retries it. A private package is the exception: `push` and `dev` can never publish it, so `push --watch` and `dev` exit 1 instead of watching. File changes are detected immediately, then coalesced — rapid saves within the debounce window collapse into a single push. If new changes arrive while a push is in progress, Knarr automatically re-pushes after it finishes so the final state is always pushed.

**Build command auto-detection:** When no `--build` command is specified and `--skip-build` is not set, Knarr auto-detects the build command from `package.json` scripts (checks `build`, `compile`, `bundle`, `tsc` in order). If no build script is found, the watcher monitors paths from the `files` field (typically `dist/`). A `files` entry that is a glob is watched as the directory above its first glob segment, so `"dist/**/*.js"` watches `dist/`, and a root-level glob such as `"*.js"` watches the package directory. With a build command, it watches source directories that exist (`src/`, `lib/`, `source/`, `app/`, `pages/`, `components/`), skipping any that hold build output (listed in `files`, or the top-level directory of `main`, `module`, or `types`), and falls back to `src/` if none are left. Set `package.json#knarr.watchPatterns` to choose the paths yourself. Build failures get logged but don't kill the watcher.

When watching output dirs directly (no build command), `awaitWriteFinish` is auto-enabled (200ms stability threshold) to avoid triggering on partially-written files.

```mermaid
stateDiagram-v2
    classDef steady fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    classDef waiting fill:#e65100,stroke:#ffb74d,color:#fff3e0
    classDef process fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    classDef success fill:#00838f,stroke:#4dd0e1,color:#e0f2f1

    [*] --> Watching
    Watching --> Coalescing: File changed
    Coalescing --> Building: Window elapsed
    Coalescing --> Coalescing: More changes (reset timer)
    Building --> Publishing: Build succeeded
    Building --> Watching: Build failed (logged)
    Publishing --> Injecting: Hash changed
    Publishing --> Watching: No changes (skip)
    Injecting --> Watching: Copied to all consumers
    Injecting --> Coalescing: Changes arrived during push

    Watching:::steady
    Coalescing:::waiting
    Building:::process
    Publishing:::process
    Injecting:::success
```

---

## `knarr dev`

Watch, rebuild, and push to all consumers. This is the recommended command for library development — equivalent to `knarr push --watch` with auto-detected build command.

```bash
cd my-lib
knarr dev                              # auto-detects build command, enters watch mode
knarr dev --all                        # watch all workspace packages
knarr dev --build "npx tsup"           # explicit build command
knarr dev --skip-build                 # watch output dirs directly
knarr dev --debounce 500               # custom coalesce delay
```

Flags:

| Flag | Description |
|---|---|
| `--all` | Watch all workspace packages in dependency order |
| `--build <cmd>` | Override build command (default: auto-detect from package.json) |
| `--skip-build` | Watch output dirs directly, skip build command detection |
| `--debounce <ms>` | Coalesce delay in milliseconds (default: `500`). A whole number, 0 or more; anything else exits 1. |
| `--cooldown <ms>` | Minimum time between builds in milliseconds (default: `500`). A whole number, 0 or more; anything else exits 1. |
| `--no-scripts` | Skip `prepack`/`postpack` lifecycle hooks |
| `-f, --force` | Force copy all files, bypassing hash comparison |
| `--notify` | Ring terminal bell on push completion |
| `--no-cascade` | Disable cascading rebuilds in `--all` mode (default: cascade enabled) |
| `--no-check` | Skip pre-flight validation checks |

**Cascading rebuilds:** When using `--all` in a workspace, cascading rebuilds are enabled by default. When package A changes and is pushed, every workspace package that depends on A, directly or through another package (a private one too), is rebuilt and pushed once, in dependency order, so each builds against its dependencies' new output. `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies` all count, except that an optional or peer dependency that points back at a dependent is ignored. A package never builds twice at once: a save during its build queues one more. A failed build skips the packages that depend on it. A state machine (idle/building/queued) per package prevents infinite loops. Use `--no-cascade` to disable this and watch packages independently.

In `--all` mode, every watcher and build line is prefixed with its package name (`@scope/a: Running: pnpm build`), and a cascade prints `@scope/a changed, rebuilding dependents: @scope/b`. After `knarr use` links a package from a workspace, its "Next" hint points at `knarr dev --all` in the workspace root.

On startup, `knarr dev`:

1. Auto-detects the build command from `package.json` scripts (`build`, `compile`, `bundle`, `tsc`)
2. Runs the build once when a build command is configured
3. Runs an initial publish + push to all consumers if the build succeeds
4. Starts watching for file changes
5. On each change: coalesce → build → publish → push to all consumers

Each watch cycle prints a compact start line and the shared push summary. Build and push failures do not stop the watcher; Knarr reports the failure, shows when the last successful push completed, and retries on your next save. Stopping the watcher stops the build it started and the processes that build started.

This is the ideal workflow for library authors:

```bash
# One-time setup:
cd my-app && npx knarr use ../my-lib
cd ../my-lib && knarr dev

# In another terminal:
cd my-app && pnpm dev
```

If Knarr is not installed globally, use `npx knarr dev`.

Then just edit files in `my-lib` — the build, publish, and push happen automatically.

JSON output: one push summary (see [`knarr push`](#knarr-push)) per push, each as one compact line, for as long as the watcher runs. Stdout is NDJSON, so a script reads it line by line and switches on each line's `event`, `"push"` for a push summary.

With `--all`, a dependency cycle between workspace packages makes the command exit 1 before building or watching anything, as `push --all` does.

---

## `knarr remove <package>`

Remove a Knarr link and restore the original npm-installed version.

```bash
knarr remove my-lib
knarr remove @scope/my-lib
knarr remove --all              # remove all linked packages
```

Flags:

| Flag | Description |
|---|---|
| `--all` | Remove all linked packages at once |
| `-y, --yes` | Skip confirmation prompts |

Removes injected files from `node_modules/` and cleans up the `.bin/` entries that point into the removed package, leaving any another package owns. Restores the backup (original npm-installed version) if one exists, and cleans up tracking state. A package that is not linked has nothing to remove, so `remove` says so and exits 0. When an interrupted `knarr add` left a copy in `node_modules` that no link records, `remove` takes that copy out and puts the original back. When another project linked in the same workspace uses the copy, `remove` leaves it in place and gives that project this one's backup, so the original returns when it is removed there. It also leaves the copy alone, and exits 1, when `consumers.json` cannot be read, and, with a warning, when `node_modules/<package>` is a link and this project has no backup. `remove --all` also covers interrupted adds that left a backup. Config entries the interrupted `add` wrote are not recorded, so check those by hand. If this was the last Knarr-linked package, removes the Knarr Vite plugin from your Vite config.

Consumer-config entries go back only when `knarr add` wrote them: the package's entry in `transpilePackages` in your next.config, and its `@source` line in your Tailwind CSS file. Each link records them in `.knarr/state.json` under `configEdits`, so an entry you wrote yourself stays. A link made by Knarr 0.3.x or by 1.0.0-canary.3 or earlier has no such record, so `remove` leaves both entries in place and tells you to check them by hand.

If your package manager reinstalled the package after you linked it, such as through `npm install my-lib@1.2.3`, the `.knarr-injected` marker is gone with the directory Knarr wrote, so that install is newer than the backup. `remove` then leaves the installed copy alone and deletes the stale backup instead of restoring it. A link made by Knarr 0.3.x or by 1.0.0-canary.2 or earlier has no marker to go by, so `remove` restores its backup as those versions did.

JSON output: `{ removedPackages, failedPackages, elapsed }`. Both are arrays of package names, the same for one package, `--all`, nothing to remove, and a declined confirmation. A removal that fails reports the package in `failedPackages` and exits 1, with or without `--all`. Removing a package that is not linked is not a failure: Knarr says there is nothing to remove, reports both arrays empty, and exits 0, so running `knarr remove <package>` twice ends the same way as running it once. An unreadable `.knarr/state.json` makes it exit 1 without results, as described under [When `.knarr/state.json` cannot be read](#when-knarrstatejson-cannot-be-read).

---

## `knarr restore`

Re-inject all linked packages after `npm install` wipes your overrides, and register the project for pushes of those packages again when `consumers.json` no longer lists it.

```bash
pnpm install      # whoops, Knarr links gone
knarr restore     # all back
```

Flags:

| Flag | Description |
|---|---|
| `--silent` | Suppress output when no packages are linked (used by postinstall hook) |

Reads `.knarr/state.json` and re-copies each linked package from the store. Missing store entries get a warning but don't stop the rest.

JSON output: `{ restored, failed, failedPackages, elapsed }`. `restored` and `failed` are counts; `failedPackages` lists the names that failed. Any failed package makes the command exit 1. An unreadable `.knarr/state.json` makes it exit 1 without results, as described under [When `.knarr/state.json` cannot be read](#when-knarrstatejson-cannot-be-read). The postinstall hook still lets the install succeed and prints a warning that the links were not restored.

---

## `knarr list`

Show linked packages.

```bash
knarr list             # linked packages in current project
knarr list --store     # all packages in the global store
knarr list --history   # build history for linked packages
```

Flags:

| Flag | Description |
|---|---|
| `--store` | List all packages in `~/.knarr/store/` instead of project links |
| `--history` | Show build history for linked packages |

Project mode shows name, version, and source path. Store mode adds publish time. History mode shows available rollback targets, newest first, each with when it was replaced.

JSON output:

- `knarr list`: `{ packages: [{ name, version, buildId, stale, sourcePath }] }`
- `knarr list --store`: `{ entries: [{ name, version, buildId, publishedAt, sourcePath, consumerCount, size }], totalSize }`
- `knarr list --history`: `{ history: { "<package>": [{ buildId, publishedAt, replacedAt, contentHash }] } }`, with `history: {}` when nothing is linked. `replacedAt` is when the build stopped being the live one, and entries are ordered by it, newest first

`--store` and `--history` list different things, so passing both exits 1 without listing either.

Project mode and history mode exit 1 without results when `.knarr/state.json` cannot be read, as described under [When `.knarr/state.json` cannot be read](#when-knarrstatejson-cannot-be-read). Store mode does not read it.

---

## `knarr status`

Check whether linked packages are healthy.

```bash
knarr status
```

For each linked package, checks that the store entry exists, the content hash still matches, and the installed copy is still the one Knarr injected. A missing copy, or one the package manager replaced (for example by `npm ci`), is reported as an issue that suggests `knarr restore`. It also compares the installed files with the store entry the link records, by file list, size and bytes, and reports files that are missing, modified, or that `knarr restore` would remove, naming the first three of each. It skips that comparison while the store holds newer content, because `knarr update` fixes that first, and drops its result when the store entry is republished while it runs. It never looks inside a nested `node_modules`, which belongs to your package manager. When a file cannot be read, it reports `cannot compare with the store: <error>` instead. `knarr explain` and `knarr doctor` run the same comparison. Because it reads the contents of every installed file, it takes longer on large packages than `knarr list`.

JSON output: `{ packages: [{ name, version, buildId, healthy, issues }] }`. An unreadable `.knarr/state.json` makes it exit 1 without results, as described under [When `.knarr/state.json` cannot be read](#when-knarrstatejson-cannot-be-read).

---

## `knarr explain [package]`

Explain why a linked package is in its current state.

```bash
knarr explain              # summarize all linked packages
knarr explain my-lib       # detailed state for one package
knarr explain @scope/lib
```

`explain` is the deep diagnostic view. It shows the source path, linked version and build ID, store entry, content hash match, registered consumers, backup status, resolved `node_modules` target, package manager strategy, issues, and the suggested next action.

Use `status` for a health check of every link, `doctor` for setup diagnostics and repair, and `explain` when you need to understand the exact state of one link.

JSON output: `{ consumerPath, stateReliable, packages }`. Each package has `name`, `status`, `summary`, `suggestedAction`, `linked`, `version`, `buildId`, `sourcePath`, `sourceExists`, `packageManager`, `store`, `nodeModules`, `backup`, `consumers`, and `issues`.

---

## `knarr update [package]`

Pull the latest versions from the store for linked packages.

```bash
knarr update              # update all linked packages
knarr update my-lib       # update a specific package
```

For each linked package, takes the version that was last published or rolled back, and checks whether its content hash differs from the linked build. If so, re-injects the updated files into `node_modules/`. Packages already up to date are skipped. Like `restore`, it registers the project for pushes of each package it re-injects when `consumers.json` no longer lists it.

Useful when another tool or teammate has published to the store, and you want to pull the changes without re-running `knarr add`.

JSON output: `{ updated, skipped, missing, failed, elapsed }`, all counts. Naming a package that is not linked prints every count as 0 and exits 1, whether or not other packages are linked. A package missing from the store or failing to update also makes the command exit 1. An unreadable `.knarr/state.json` makes it exit 1 without results, as described under [When `.knarr/state.json` cannot be read](#when-knarrstatejson-cannot-be-read).

With `--dry-run`, nothing is written: each package it would pull is reported as `[dry-run] Would update ...`, `updated` counts the packages that would change, and the mutation report follows.

---

## `knarr clean`

Remove unreferenced store entries and stale consumer registrations. Also available as `knarr gc`.

```bash
knarr clean
knarr gc          # alias for knarr clean
```

Flags:

| Flag | Description |
|---|---|
| `-y, --yes` | Skip confirmation prompts |

Performs three cleanup passes:

1. **Stale consumers** — removes entries in `~/.knarr/consumers.json` that point to directories that no longer exist on disk.
2. **Unreferenced store entries** — removes packages from `~/.knarr/store/` that are not linked by any active consumer.
3. **Orphaned temp directories** — removes the `<entry>.tmp-<pid>-<ms>` and `<entry>.old-<ms>` directories an interrupted publish or rollback leaves in `~/.knarr/store/` (and the `<entry>.restore-old-<pid>-<ms>` directories of older versions), and the `<build-id>.tmp-<pid>-<ms>` directories it leaves in an entry's `history/`. The age comes from the timestamp in the name, and directories younger than 5 minutes are kept because their publish may still be running. An `.old` directory whose entry is missing is the only copy of that build, so it is kept too; the next publish or rollback puts it back.

Safe to run at any time. Does not affect packages that are actively linked. An entry that is published or linked while `clean` runs is kept. Reports reclaimed disk space after cleanup. If `~/.knarr/consumers.json` is corrupt, or a newer Knarr wrote its format, `clean` exits with an error and deletes nothing.

JSON output: `{ removedConsumerCount, removedPackageCount, removedEntryCount, removedOrphanCount, reclaimedBytes, elapsed }`, all numbers. A declined confirmation prints the same shape, reporting the stale consumer registrations already cleaned and zero for the rest.

---

## `knarr doctor`

Run diagnostic checks on your Knarr setup.

```bash
knarr doctor
knarr doctor --fix
```

Flags:

| Flag | Description |
|---|---|
| `--fix` | Apply safe automatic repairs |

Checks performed:

| Check | What it verifies |
|---|---|
| Store directory | The store exists and reports its entry count |
| Global registry | `consumers.json` exists and reports registration count; fails when the file is corrupt or a newer Knarr wrote its format |
| Stale registry entries | Every registration in `consumers.json` points at a project that still exists and still has the link |
| Consumer state | `.knarr/` is a directory, `.knarr/state.json` is readable, and it has linked packages |
| Store: *package* | One per linked package: the store has a matching entry and its content hash matches the link |
| node_modules: *package* | One per linked package: the injection target resolves and holds that package at the linked version |
| Package manager | The detected package manager |
| Yarn linker | Yarn's `nodeLinker` mode is one Knarr supports (only on Yarn projects) |
| Bundler | A bundler config was detected |
| Vite integration | The Knarr Vite plugin is in the Vite config (only when a Vite, Vitest, Astro or Nuxt config was detected). For Astro and Nuxt, `--fix` leaves the config alone and the check prints the edit to make |
| Webpack integration | The Knarr webpack plugin is in the webpack or rspack config (only when one was detected). `--fix` leaves the config alone and the check prints the lines to add |
| Next.js integration: *package* | One per linked package: it is in `transpilePackages` (only when a Next.js config was detected) |
| .gitignore | `.knarr/` is listed |
| Postinstall restore | `package.json` restores links after installs |
| Node.js version | The running Node.js is in Knarr's supported range (`package.json#engines`: 22.22.2+, 24.15+, or 26+) |

Each check reports PASS, WARN, or FAIL with an actionable message. By default, `doctor` is read-only. With `--fix`, Knarr repairs safe setup issues such as stale consumer registrations, missing `.knarr/` ignores, missing restore hooks, missing state files, and supported bundler integration gaps. Corrupt state files are never rewritten automatically; Knarr prints the recovery commands instead. `--fix` only sets up a directory that has a `package.json`, and it refuses to touch a project whose `package.json` is not valid JSON, so running it in the wrong directory leaves that directory alone. A `transpilePackages` entry `--fix` adds is recorded in `.knarr/state.json` like one from `knarr add`, so `knarr remove` takes it back. `doctor` exits with code 1 when any check fails and `--fix` did not repair it, so CI can gate on it. A repair that `--fix` attempts and that throws turns its check into a FAIL, with the error as `unfixableReason`, so `knarr doctor --fix && pnpm install` stops there.

JSON output: `{ results: [{ name, status, message, fixable, fixed, fixes, unfixableReason }], failureCount, warningCount, fixedCount, plannedFixCount, dryRun }`. `failureCount` and `warningCount` count only the checks still unresolved after `--fix`, so a warning `--fix` repaired is reported in `fixedCount` and nowhere else. For every check that is not PASS, `fixable` is `true` exactly when `unfixableReason` is `null`; a PASS check is never fixable and never carries a reason. `name` and `message` are human-readable text, not stable identifiers: they carry package names, paths and counts, and their wording changes between releases. Match on `status`, `fixable` and `fixed` instead.

---

## `knarr migrate`

Migrate from yalc to Knarr.

```bash
knarr migrate
knarr migrate --from ../my-lib
```

Flags:

| Flag | Description |
|---|---|
| `--from <path>` | Publish and link a local package before cleanup (best for one-package yalc migrations) |
| `-y, --yes` | Skip confirmation prompts |
| `--no-check` | Skip pre-flight validation checks before publishing `--from` |

Detects yalc usage in the current project and cleans it up:

1. Reads `yalc.lock` to identify previously linked packages
2. Publishes and links a local source path when `--from` is provided
3. Replaces each `file:.yalc/` or `link:.yalc/` entry in `package.json` with the range yalc replaced, which `yalc.lock` records as `replaced`. Without a recorded range, or when the recorded value is anything but a plain version range or dist-tag (a `file:`, `git+`, `npm:` or URL spec, say), it removes the entry and warns
4. Removes `node_modules/<package>` links that point into `.yalc/`, so none is left dangling. Run your package manager's install afterwards to get the restored dependencies
5. Deletes the `.yalc/` directory
6. Deletes `yalc.lock`
7. Prints next steps (your package manager's install, `knarr init`, `knarr add`, or `knarr dev`)

A `yalc.lock` or `package.json` that cannot be parsed stops it with exit code 1 before it changes anything.

A `--dry-run` never asks for confirmation, so it also runs without `--yes` when there is no TTY.

Linking comes first so that a refused publish, such as a pre-flight error, leaves the yalc setup in place to retry with. If no yalc usage is detected, it exits without changes. See [Migrating from yalc](migrating-from-yalc.md) for a full guide.

JSON output: `{ migrated, packages, linkedPackages, plannedLinks, elapsed }`. `packages` and `linkedPackages` list package names; `plannedLinks` lists the `knarr add` commands a dry run would run.

---

## `knarr reset`

Remove all Knarr links and tear down Knarr from the current project. This is the inverse of `knarr init` — it restores everything to a clean state.

```bash
knarr reset
knarr reset --yes        # skip confirmation
```

Flags:

| Flag | Description |
|---|---|
| `-y, --yes` | Skip confirmation prompts |

What it does:

1. Removes all linked packages and puts their originals back, also for a `knarr add` that was interrupted before it recorded the link. If one fails, `reset` keeps `.knarr/` with the backups and exits 1
2. Deletes the `.knarr/` directory
3. Removes the `postinstall` hook from `package.json`

If any package can't be removed, `reset` stops before step 2, keeps `.knarr/` and its backups so you can run it again, and exits 1. It also exits 1 without changing anything when `.knarr/state.json` is unreadable, because it can't tell which packages are linked.

JSON output: `{ reset, removed, elapsed }`. `reset` is `false` and `removed` is `0` when the project has no `.knarr/` directory, and likewise when the confirmation is declined. `reset` is also `false` when it stops on an error.

---

## `knarr rollback`

Restore a previous build from history. After publishing, Knarr keeps the last 3 builds (configurable) so you can quickly revert.

```bash
knarr rollback                          # restore previous build
knarr rollback --build-id abc12345     # restore a specific build
knarr rollback --yes                   # skip confirmation
```

Flags:

| Flag | Description |
|---|---|
| `--build-id <id>` | Specific build ID to restore (default: previous build) |
| `-y, --yes` | Skip confirmation prompts |

After restoring, Knarr automatically pushes the restored build to all consumers. The push fails when `~/.knarr/consumers.json` is corrupt or a newer Knarr wrote it. Use `knarr list --history` to see available builds.

JSON output: `{ rolledBack, buildId, pushSucceeded, pushSummary, pushError }`. `pushSucceeded` is `true` when the push after the restore reached every consumer. `pushSummary` is a push summary or `null`. The command exits 1 when there is no build history, the `--build-id` is not in history, the restore fails, or the push after it fails.

---

## `knarr check`

Validate package configuration before publishing. Checks that entry points, exports paths, types, and bin paths are in the files the package publishes.

```bash
knarr check                # check current directory
knarr check ../my-lib      # check a specific directory
```

Checks performed:

| Check | Severity | What it verifies |
|---|---|---|
| `NO_PACKAGE_JSON` | error | The directory has a package.json |
| `INVALID_PACKAGE_JSON` | error | The package.json parses as JSON |
| `MISSING_PATH` | error | `main`, `module`, `types`, `typings`, a string `react-native` and a string `exports` resolve to a published file |
| `EXPORTS_PATH_MISSING` | error | Every target in the `exports` map resolves to a published file |
| `BIN_PATH_MISSING` | error | `bin` entry points are published |
| `EMPTY_FILES` | warn | `files` field is present in package.json |
| `TYPES_CONDITION_ORDER` | warn | `types` condition comes before `import`/`require`/`default` |

Paths are checked against the files that will be published, the same list `npm pack` produces. A file that exists on disk but that `files` or `.npmignore` leaves out is an error, so `main: "./src/index.js"` next to `files: ["dist"]` fails. `publishConfig.main`, `publishConfig.exports` and the other path overrides win over the top-level fields, and a `publishConfig.directory` is checked from that directory, using its own package.json when it has one.

A path counts as resolved the way the runtime resolves it, not as a literal file name:

- `main` and `module` resolve as the path itself, with a `.js`, `.json` or `.node` extension added, or as a directory holding `index` with one of those extensions. So `main: "lib/index"` and `module: "lib"` are fine.
- `types` and `typings` resolve the same way with `.d.ts`, so `typings: "types/index"` is fine.
- `react-native` resolves the way Metro resolves it: the path itself, or with a `.js`, `.jsx`, `.ts`, `.tsx`, `.json`, `.mjs` or `.cjs` extension, optionally after an `.ios`, `.android` or `.native` suffix, or as a directory holding such an `index`. The object form of `react-native` is not checked.
- A leading `./` and Windows `\` separators are ignored when a path is compared with the published files.
- An `exports` target containing `*` is checked only as far as the directory in front of the `*`, because the rest is substituted per subpath. A target ending in `/` is checked as a directory.
- An `exports` target that is an array is an error only when none of its entries resolve, because the runtime needs one. A `null` target is not exported and is never an error.

Pre-flight checks also run before `knarr publish`, `knarr push`, `knarr add --from` and `knarr use`. An error stops those commands before anything reaches the store, and the message lists the issues. Pass `--no-check` to publish anyway. Watch modes (`knarr push --watch`, `knarr dev`) print the same errors and push anyway, because a save during a build often leaves an entry point missing for a moment and the watcher has to survive it.

JSON output: `{ issues: [{ code, severity, message }], passed }`. When any issue is an error, `passed` is `false` and the command exits 1. Warnings alone exit 0.

---

## Global flags

These flags can be passed to any Knarr command:

| Flag | Alias | Description |
|---|---|---|
| `--verbose` | `-v` | Enable verbose debug logging. Logs skipped files, symlink resolution, store operations, and timing to stderr. |
| `--dry-run` | | Preview changes without writing files. Prints a grouped summary of all mutations that would have been performed (copies, removes, mkdir, bin links, lock acquisitions, lifecycle hooks, commands). Watch modes preview the initial build/push once and exit without starting file watchers. |
| `--json` | | Output machine-readable JSON to stdout. Suppresses human-readable log output. |
| `--version` | | Print Knarr's version and exit 0. Accepted on any command. |
| `--help` | `-h` | Print the command's usage and exit 0. With `--json`, prints `{ usage }`. |

Any other flag is a usage error. Knarr exits 1 without running the command and names the closest flag it knows, so `knarr publish --dryrun` reports the typo instead of publishing. A script that passed a flag Knarr ignored now fails loudly. Each flag is matched by its own name, its camelCase spelling, its alias, and `--no-<flag>` for a boolean, and `--flag=value` works wherever `--flag value` does.

A value flag without a value (`--build-id=` or `--build-id ""`), an empty argument and an argument the command does not take are usage errors too, so `knarr reset my-lib --yes` does not reset every link. Prompts read from stdin and write to stderr.

Examples:

```bash
knarr push --verbose              # detailed debug output
knarr publish --dry-run           # preview without writing (prints mutation summary)
knarr status --json               # structured output for scripts
knarr push --json --verbose 2>debug.log   # JSON to stdout, debug logs to stderr
```

When `--json` is active, structured output goes to stdout and progress lines are dropped. Warnings, errors and their suggestions go to stderr, as do verbose logs when combined with `--json`, so you can capture them separately.

Each command's JSON has one shape, listed under the command above. Every key is present on every run, including when there is nothing to do: counts are `0`, lists are `[]`, and values that don't apply are `null`. With `--dry-run`, the object also gets `dryRun: true` and `mutations`, the list of writes Knarr would have made.

### Scripts, CI, and agents (no TTY)

Knarr never waits on a prompt when stdin is not a terminal:

- A question with a safe default (for example, "Run detected build command?") takes that default and prints a note on stderr.
- A confirmation for a destructive step (`remove`, `clean`, `reset`, `rollback`, `migrate`) exits with code 1 and asks you to re-run with `--yes`.
- A choice (`knarr init` role) exits with code 1 and names the flag to pass (`--role consumer` or `--role library`).

Pass `--yes` (and `--role` for `init`) to make scripted runs explicit.

---

## Configuration

Set these in the linked package's `package.json` under `knarr`. A command-line flag overrides the matching field. Knarr ignores a field with the wrong type.

| Field | Type | Used by | Description |
|---|---|---|---|
| `buildCmd` | string | `push --watch`, `dev` | Build command to run before each push. `init` saves the detected one here. |
| `watchPatterns` | string[] | `push --watch`, `dev` | Paths to watch instead of the detected source directories. |
| `debounce` | number | `push --watch`, `dev` | Coalesce delay in milliseconds (default: `500`). `--debounce` overrides it. |
| `cooldown` | number | `push --watch`, `dev` | Minimum time between builds in milliseconds (default: `500`). `--cooldown` overrides it. |
| `notify` | boolean | `push --watch`, `dev` | Ring the terminal bell after each push. `--notify` overrides it. |
| `historyLimit` | number | `publish`, `push`, `dev`, `rollback` | How many earlier builds to keep per version for `rollback` (default: `3`, `0` keeps none). |

```json
{
  "knarr": {
    "buildCmd": "tsup",
    "watchPatterns": ["src"],
    "historyLimit": 5
  }
}
```

## Environment

| Variable | Description |
|---|---|
| `KNARR_HOME` | Override the store location (default: `~/.knarr/`) |
| `KNARR_HOOK_TIMEOUT` | Lifecycle hook timeout in milliseconds (default: `30000`). Must be a whole number from 1 to 2147483647; any other value stops a publish with an error before it starts. A publish that waits for another publish of the same package waits up to four times this value plus a minute. |
| `KNARR_VERBOSE` | Set to `1` to make the Vite plugin log its watcher setup, like `knarr({ verbose: true })` |

```bash
KNARR_HOME=/tmp/my-store knarr publish
```
