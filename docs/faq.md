# FAQ

## Why not symlinks?

By default, Node.js resolves `require()` and `import` from the symlink's **real path**, not the link location. When a library is symlinked from outside the consumer project, its `require('react')` resolves from the library's own `node_modules/`, not the consumer's. This can create two separate instances of React (or any shared dependency), which causes:

- "Invalid hook call" errors in React
- `instanceof` checks returning false
- Context not propagating across module boundaries
- Bundlers like Vite and Turbopack not detecting changes (symlink target is outside the watched project root)

Knarr copies files directly into `node_modules/`, so the library resolves dependencies from the consumer's `node_modules/` tree, just like a real npm-installed package.

See [Comparison](comparison.md) for a detailed side-by-side with native pnpm options, symlink workflows, yalc, and Knarr.

## How does copy-on-write (CoW) work?

When Knarr copies files, it probes each volume for reflink support using `COPYFILE_FICLONE_FORCE`. The result is cached per volume root, so the probe only happens once per process:

- **macOS (APFS):** The copy is instant and uses no additional disk space until one side is modified.
- **Linux (btrfs, XFS with reflink):** Same behavior.
- **Windows (ReFS):** Same behavior.

On filesystems that do not support reflinks (ext4, NTFS), Knarr caches the failure and all subsequent copies on that volume go straight to a plain `copyFile` — no wasted syscalls retrying an unsupported operation.

Knarr also copies incrementally: it compares file sizes first (fast reject), and when sizes match it compares the bytes of source and destination. Mtimes are not trusted, because a build can rewrite a file within the filesystem's mtime resolution. Only files whose content changed get copied. Files removed from the source are deleted from the destination. All comparisons run in parallel, throttled to the available CPU core count (at least 8).

## How is Knarr different from yalc?

The main differences:

1. **Knarr does not add local dependency specs.** The default `yalc add` flow writes a `file:.yalc/my-lib` or `link:` dependency into `package.json`. Knarr keeps the consumer's dependency spec pointed at the normal package version, though setup helpers may still add a restore hook or bundler config.

2. **Different local state.** yalc commonly creates `.yalc/` and `yalc.lock` in the consumer. Knarr uses a global store at `~/.knarr/store/` and a gitignored `.knarr/` directory for consumer state and backups.

3. **pnpm virtual-store injection.** Knarr detects pnpm and follows the `.pnpm/` symlink chain to inject files at the existing package location when possible. Native pnpm `workspace:`, `file:`, and `dependenciesMeta.*.injected` are still better choices when they fit your workspace.

4. **Built-in build/push loop.** yalc has `yalc push` and `yalc publish --push`; Knarr has `knarr dev` and `knarr push --watch --build "cmd"` for rebuilding and pushing to registered consumers continuously.

5. **Incremental copy into consumers.** Knarr compares size, then bytes where needed, then only copies changed files into each consumer.

6. **Backup and restore.** Knarr backs up the original installed package and restores it on `knarr remove`. `knarr restore` re-injects linked packages after installs replace `node_modules`.

See [Migrating from yalc](migrating-from-yalc.md) for a step-by-step migration guide.

## Does Knarr modify package.json?

Knarr never rewrites dependency version specifiers to local `file:` or `link:` paths. Some setup and repair helpers can edit `package.json`:

- `knarr init`, `use`, and `add` may add a `postinstall` restore hook (see [What happens when I run npm install](#what-happens-when-i-run-npm-install--pnpm-install) below)
- Vite auto-configuration may install `knarr` as a dev dependency so `knarr/vite` resolves from the consumer project
- Missing dependency prompts may install dependencies if you accept them

The normal Knarr link state lives in gitignored project files:

- `.knarr/state.json` -- tracks which packages are linked
- `.knarr/backups/` -- backup of original installed packages

Knarr does not intentionally edit lockfiles except through package-manager install commands that you approve.

## What about pnpm strict mode?

pnpm's strict mode (the default since pnpm v7) prevents packages from importing dependencies they did not declare. Knarr works with strict mode because:

1. Knarr injects files into the existing `node_modules/<pkg>` directory that pnpm already set up. It does not create new package entries or modify the dependency graph.

2. Knarr follows pnpm's symlink chain: `node_modules/<pkg>` -> `.pnpm/<pkg>@<version>/node_modules/<pkg>`. Files are written at the real path, preserving pnpm's virtual store structure.

3. The library's dependencies are still resolved through pnpm's normal dependency tree. Knarr only replaces the library's own files (source, types, package.json), not its dependencies.

If the library you are developing has a dependency that is not installed in the consumer, `knarr add` offers to install it with the consumer's package manager (`--yes` accepts). If you decline, it prints the command to run. Dependencies that are local packages or that use a non-registry range are only reported.

Packages listed in `bundleDependencies` are not copied. Install them in the consumer.

## Should I use Knarr in CI?

Usually no. Prefer canary or prerelease packages for CI and release validation
because they go through the registry and the consumer's normal package-manager
install path.

Knarr can still be used for narrow same-checkout smoke tests when publishing a
canary is unavailable, but treat that as a weaker signal. See
[CI/CD: Prefer Canary Builds](ci-cd.md).

## How do I clean up the store?

The global store at `~/.knarr/store/` grows as you publish packages. To clean it up:

```bash
knarr clean
```

This removes:

- **Stale consumer registrations** -- entries in `~/.knarr/consumers.json` pointing to directories that no longer exist.
- **Unreferenced store entries** -- packages in the store that are not linked by any active consumer.

To see what is in the store before cleaning:

```bash
knarr list --store
```

To remove everything and start fresh:

```bash
rm -rf ~/.knarr
```

This deletes the store, the consumers registry, and all metadata. Existing linked packages in `node_modules/` will continue to work (they are real copies), but `knarr restore`, `knarr update`, and `knarr push` will not function until you re-publish.

## Does Knarr work with Yarn PnP?

Yarn PnP (Plug'n'Play) does not use `node_modules/` at all, so Knarr's copy-based approach does not apply. Knarr requires a traditional `node_modules/` layout.

Knarr detects this automatically and exits early with a clear error message:

```
Error: Yarn PnP mode is not compatible with Knarr.

Knarr works by copying files into node_modules/, but PnP eliminates
node_modules/ entirely. To use Knarr with Yarn Berry, add one of these
to .yarnrc.yml:

  nodeLinker: node-modules
  nodeLinker: pnpm

Then run: yarn install
```

If you use Yarn Berry, set the linker mode in `.yarnrc.yml`:

```yaml
nodeLinker: node-modules
# or use Yarn's pnpm linker:
# nodeLinker: pnpm
```

Then run `yarn install` to recreate `node_modules/`.

With `nodeLinker: pnpm`, Knarr follows Yarn's `.store/` symlink chain automatically.

## Does Knarr work with Deno?

Only when Deno runs with `"nodeModulesDir": "manual"`. In that mode Deno resolves npm packages from the `node_modules/` that Knarr writes to. It is the default when the project has a `package.json`, and `"none"` is the default otherwise. With `"auto"` or `"none"`, Deno manages its own copies and never reads the linked package, and `npm:` imports still come from the registry. `knarr add` and `knarr use` warn when `deno.json` or `deno.jsonc` sets one of those modes.

`deno install` does not run the Knarr `postinstall` hook until you allow it with `deno approve-scripts`. Run `knarr restore` after an install instead.

## Does Knarr check peer dependency versions?

No. `knarr add`, `knarr push` and `knarr doctor` warn when a required peer dependency of the linked package is missing from the consumer, but they don't compare its version with the peer range. A library that needs `react >=20` links into an app on React 19 without a warning.

## Can I use Knarr with private packages?

Yes. By default, Knarr skips packages that have `"private": true` in `package.json`. To publish a private package, use the `--private` flag:

```bash
knarr publish --private
```

Typical for internal monorepo packages that aren't published to npm.

## Can I preview changes before running a command?

Yes. Pass `--dry-run` to any command to see what would happen without writing files:

```bash
knarr publish --dry-run
knarr push --dry-run
```

Knarr prints a grouped summary of all mutations it would perform: file copies, removals, directory creation, bin links, lock acquisitions, lifecycle hooks, and skipped commands. With `--json`, the summary is output as structured JSON.

## What happens when I run npm install / pnpm install?

Running `npm install` or `pnpm install` replaces files in `node_modules/`, which overwrites Knarr's injected files. To get them back:

```bash
knarr restore
```

Usually you don't have to. `knarr init`, `use`, and `add` add a `postinstall` hook that re-applies your links after every plain install (`npm install`, `pnpm install`, `yarn`, `bun install`):

```json
"postinstall": "node -e \"try{require('./.knarr/restore.cjs')}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e}\""
```

- The hook runs `.knarr/restore.cjs`, a local file (`.knarr/` is gitignored) that Knarr rewrites each time you link. It records the Knarr CLI that created the links, so it works after `npx knarr use` without a global install.
- For teammates and CI without `.knarr/`, the hook does nothing and never fails the install.
- If it can't find Knarr, it prints `[knarr] Linked packages were NOT restored` instead of failing silently. Yarn 4 hides a postinstall script's output, so you won't see that warning there.

Three cases still need a manual `knarr restore`:

- Yarn 4 with `nodeLinker: pnpm` does not rerun the root `postinstall` after you delete `node_modules/` and run `yarn install`. Its install state lives in `.yarn/install-state.gz`, and Yarn skips the build step while that file says the project is already built. Nothing warns. Run `knarr restore`, or delete `.yarn/install-state.gz` before installing.
- `npm install <pkg>` and `npm uninstall <pkg>` don't run the root `postinstall`, and they prune packages that aren't in `package.json`. A linked package that *is* declared in `package.json` survives them.
- Projects set up by Knarr 0.1.x have the old hook (`knarr restore --silent || ...`), which only works with `knarr` on PATH. Run `knarr doctor --fix` or re-run `knarr use` to upgrade it.
