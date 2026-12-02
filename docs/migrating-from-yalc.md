# Migrating from yalc

Both tools solve the same problem (local package development), so the migration is mostly mechanical. This page walks through it.

## 60-second migration

```bash
cd my-app
npx knarr migrate
npx knarr use ../my-lib

cd ../my-lib
knarr dev
```

## Key differences

| | yalc | Knarr |
|---|---|---|
| **package.json** | `yalc add` writes `file:.yalc/` or `link:` deps by default; `yalc link` and `--pure` avoid that | Does not rewrite dependency specs to local paths; setup helpers may add restore or bundler config |
| **Project artifacts** | Usually `.yalc/` + `yalc.lock` | Gitignored `.knarr/` state and backups |
| **Lock file** | `yalc.lock` in project root | `.knarr/state.json` (gitignored) |
| **pnpm fit** | yalc can be used with workspaces, but its default `add` workflow is separate from pnpm's virtual-store model | Follows existing `.pnpm/` symlinks when injecting into pnpm installs |
| **Watch/update loop** | `yalc push` / `yalc publish --push`; external watchers are optional | Built-in `knarr dev` or `knarr push --watch` |
| **After install** | `yalc add` can reinstall from `.yalc` if artifacts remain; `yalc link` symlinks need relinking | `knarr restore`, optionally via `postinstall` hook |
| **Incremental consumer copy** | yalc updates package contents; `--changed` can skip unchanged publish/push work | Size check then byte comparison; only changed files copied into consumers |
| **Backup/restore** | No | Yes, original npm version backed up |
| **Git guardrails** | yalc documents `yalc check` for user-managed hooks | No git hooks |

## Automated migration

Knarr provides a `migrate` command that cleans up yalc artifacts:

```bash
cd my-app
knarr migrate
knarr migrate --from ../my-lib
```

This command:

1. Reads `yalc.lock` to find which packages were linked via yalc
2. Publishes and links the `--from` source, when one is given
3. Restores the range yalc replaced (`yalc.lock` records it as `replaced`) in place of each `file:.yalc/` or `link:.yalc/` entry in `package.json` (dependencies, devDependencies, peerDependencies). With no recorded range, or one that is not a plain version range or dist-tag, it removes the entry and warns
4. Removes `node_modules/<package>` links that point into `.yalc/`
5. Deletes the `.yalc/` directory
6. Deletes `yalc.lock`
7. Prints next steps

A `yalc.lock` or `package.json` that cannot be parsed stops it with exit code 1 before it changes anything.

For a one-package migration, pass `--from` to publish the local package, link it, and clean up yalc in one pass:

```bash
npx knarr migrate --from ../my-lib
```

The link comes before the cleanup, so a publish Knarr refuses, such as one that fails a [pre-flight check](commands.md#knarr-check), leaves your yalc setup in place. Fix the package and run the same command again, or pass `--no-check` to publish anyway.

Without `--from`, `migrate` cleans up yalc artifacts and prints the exact `knarr add --from <path>` follow-up commands. Run your package manager's install afterwards to put the registry versions back in `node_modules/`.

`knarr migrate --dry-run` lists what it would do and needs no `--yes`.

## Manual migration

If you prefer to do it by hand, or if `knarr migrate` does not cover your setup:

### 1. Remove yalc from the consumer project

```bash
# Revert any yalc-added packages
yalc remove --all

# Delete yalc artifacts
rm -rf .yalc yalc.lock
```

Check `package.json` to make sure no `file:.yalc/` references remain. If they do, restore the original version specifiers (e.g., `"my-lib": "^1.0.0"`).

### 2. Restore clean dependencies

```bash
pnpm install    # or npm install / yarn install
```

This gets you back to a clean `node_modules/` with the registry-published versions.

### 3. Set up Knarr

```bash
npx knarr init
```

This creates `.knarr/`, adds it to `.gitignore`, and wires up the `postinstall` hook.

### 4. Publish and link your packages

For each local package you were developing with yalc:

```bash
# In the library directory
cd ../my-lib
pnpm build
knarr publish

# In the consumer directory
cd ../my-app
knarr add my-lib
```

Or in one step:

```bash
cd my-app
npx knarr use ../my-lib
```

### 5. Set up watch mode

Replace your yalc push watcher with Knarr's built-in watch:

```bash
# Before (yalc)
# Terminal 1: your build watcher runs yalc push --changed
# Terminal 2: pnpm dev

# After (Knarr)
# Terminal 1:
cd my-lib
knarr dev                                # auto-detects build command

# Terminal 2:
cd my-app
pnpm dev
```

`knarr dev` auto-detects the build command from `package.json` scripts. For explicit control, use `knarr push --watch --build "pnpm build"`.

### 6. Clean up global yalc store (optional)

yalc stores packages in `~/.yalc/`. Once you have confirmed everything works with Knarr, you can delete it:

```bash
rm -rf ~/.yalc
```

## Things Knarr handles differently

### No git hooks

yalc documents `yalc check` for teams that want a precommit or pre-push guard against committing yalc dependencies. Knarr does not add git hooks. Because Knarr does not rewrite dependency specs to local paths, the main accidental-commit risk is lower.

### No local dependency specs

The default `yalc add` flow rewrites dependency versions to `file:.yalc/my-lib` or `link:`. This means `git diff` shows changes, CI might install from the local artifact if those changes are committed, and publishing the consumer with that manifest would preserve the local override.

Knarr keeps the real version from the registry in your dependency list and overwrites files inside `node_modules/` at runtime. `knarr init` and bundler repair helpers can still edit config or scripts; they do not replace package dependency ranges with local paths.

### postinstall hook

Knarr adds a `postinstall` hook that re-applies linked packages after plain installs. It works without a global `knarr` and is a no-op for teammates who don't use Knarr. See the [FAQ](faq.md#what-happens-when-i-run-npm-install--pnpm-install).

### Verify with doctor

After migrating, run `knarr doctor` to confirm the setup:

```bash
knarr doctor
```
