# Troubleshooting

## HMR not working after push

**Symptom:** You run `knarr push` and the bundler does not pick up the changes.

**Cause:** Most often this is bundler caching. Vite pre-bundles dependencies into `.vite/deps/` and serves the cached version. Changes to `node_modules/` files are invisible unless the package is excluded from pre-bundling.

**Fix:**

1. Ensure the Knarr Vite plugin is in your config:

```ts
// vite.config.ts
import knarr from 'knarr/vite'

export default defineConfig({
  plugins: [knarr()],
})
```

`knarr add` and `knarr init` auto-inject this plugin when they detect Vite. If it was missed, add it manually or re-run `knarr init`.

2. Delete the Vite cache and restart the dev server:

```bash
rm -rf node_modules/.vite
pnpm dev
```

3. For Webpack with `cache: { type: 'filesystem' }`, use the Knarr webpack plugin to automatically handle cache invalidation:

```js
// webpack.config.js
const { KnarrWebpackPlugin } = require('knarr/webpack')
module.exports = { plugins: [new KnarrWebpackPlugin()] }
```

If not using the plugin, delete `.cache/` or `node_modules/.cache/` and restart.

4. If filesystem events are not being detected at all (rare), enable polling in Vite:

```ts
server: {
  watch: {
    usePolling: true,
    interval: 500,
  },
},
```

See [Bundler Guide](bundlers.md) for full details.

---

## Files not updating after push

**Symptom:** `knarr push` says it pushed, but `node_modules/` still has old files.

**Steps:**

1. Run `knarr status` to check the health of linked packages. It reports stale entries, hash mismatches, and missing files.

2. Run `knarr update` to pull the latest versions from the store into `node_modules/`.

3. If the problem persists, run `knarr doctor` for a full diagnostic.

4. As a last resort, remove and re-add the package:

```bash
knarr remove my-lib
knarr add my-lib --from ../my-lib
```

---

## pnpm symlink resolution issues

**Symptom:** After `knarr add`, the package is not found or imports resolve to the wrong location.

**Cause:** pnpm uses a `.pnpm/` virtual store with symlinks. Knarr follows the symlink chain to write files at the real directory inside `.pnpm/`. If the symlink structure is broken (for example, after a partial `pnpm install`), injection may fail.

**Fix:**

1. Run a clean install to restore the symlink structure:

```bash
pnpm install
knarr restore
```

2. Check that the package is installed via pnpm. If the app declares it, Knarr writes into its virtual-store copy and recreates a missing `node_modules/<pkg>` symlink. If the app does not depend on the package yet, Knarr creates a plain `node_modules/<pkg>` directory, which works but is not a pnpm-managed install. If the app declares the package and the virtual store lacks it, Knarr warns and does the same; run `pnpm install` and `knarr add <pkg>` to fix that.

3. Run `knarr doctor` to verify detection:

```bash
knarr doctor
```

It reports the detected package manager. If it shows the wrong one, check `package.json#packageManager` first, then verify that the expected lockfile (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, or `package-lock.json`) is present.

---

## Yarn PnP mode is not compatible

**Symptom:** `knarr add`, `knarr restore`, `knarr update`, or `knarr doctor --fix` reports that Yarn PnP mode is not compatible with Knarr.

**Cause:** Yarn Plug'n'Play removes the physical `node_modules/` tree. Knarr copies package files into `node_modules/`, so it needs a node_modules-compatible Yarn linker.

**Fix:**

1. Choose a linker in `.yarnrc.yml`:

```yaml
nodeLinker: node-modules
# or:
# nodeLinker: pnpm
```

2. Reinstall dependencies and restore Knarr links:

```bash
yarn install
knarr restore
```

If a Yarn Berry project has `.yarnrc.yml` but no `nodeLinker`, Yarn defaults to PnP. Set the linker explicitly before running Knarr setup or `doctor --fix`.

---

## Permission errors on Windows

**Symptom:** `EPERM` or `EACCES` errors when Knarr tries to write to `node_modules/` or the store.

**Causes and fixes:**

1. **Antivirus or Windows Defender** may lock files in `node_modules/`. Exclude your project directory and `~/.knarr/` from real-time scanning.

2. **File locks from running processes.** If your dev server or IDE has files open in `node_modules/<pkg>/`, Knarr cannot overwrite them. Stop the dev server, run `knarr push`, then restart.

3. **Read-only or locked files.** Knarr replaces each changed file, and `.knarr/state.json`, by writing a temp file next to it and renaming it over the old one. On Windows that rename retries for about a second while another process holds the file open, and it clears the read-only attribute on a file it is replacing inside the store or the injected package. It still fails on a file that stays locked for longer than that. Run:

```bash
knarr remove my-lib
knarr add my-lib
```

4. **Long paths.** Windows has a 260-character path limit by default. If your package has deeply nested paths, enable long paths in Git and Windows:

```bash
git config --global core.longpaths true
```

And enable the Windows long paths group policy or set the registry key `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled` to `1`.

5. **`EPERM` with `syscall: 'symlink'` (Knarr 0.1.3 and older).** Creating symlinks on Windows needs Developer Mode or an elevated shell. Older Knarr versions failed when backing up an npm `file:` dependency, which npm installs as a junction. Upgrade Knarr: it now recreates directory links as junctions, which need no extra privilege. Enabling Developer Mode (Settings → System → For developers) also works around it.

---

## "Store entry missing" errors

**Symptom:** `knarr restore`, `knarr update`, or `knarr status` warns that a store entry is missing.

**Cause:** The global store at `~/.knarr/store/` does not have the expected `name@version` entry. This happens when:

- The store was cleaned (`knarr clean`) while consumers still reference the entry.
- `KNARR_HOME` was set to a different location during publish than during restore.
- The store directory was manually deleted.

**Fix:**

1. Re-publish the package:

```bash
cd /path/to/my-lib
knarr publish
```

2. Check that `KNARR_HOME` is consistent. If you override it, make sure both publish and restore use the same value.

3. Run `knarr doctor` to see which entries are missing and what action to take.

---

## General debugging with --verbose

Pass `--verbose` (or `-v`) to any Knarr command for detailed debug output:

```bash
knarr push --verbose
knarr add my-lib --verbose
knarr restore --verbose
knarr status --verbose
```

Verbose mode logs:

- Skip decisions for unchanged files
- Symlink resolution paths (useful for pnpm debugging)
- Store read/write operations
- Consumer registry lookups
- Timing information for each phase

Combine with `--json` for machine-readable output:

```bash
knarr status --json
knarr push --json --verbose 2>debug.log
```

With `--json`, structured JSON is printed to stdout and progress lines are dropped. Warnings, errors, their suggestions and verbose debug logs go to stderr, so you can redirect them separately.

---

## Common error messages

| Error | Meaning | Fix |
|---|---|---|
| `Package "x" is not linked in this project` | You ran `knarr update x` for a package that was never added via `knarr add` | Run `knarr add x` first |
| `No consumers registered` | `knarr push` found no projects with this package linked | Run `knarr add` in a consumer project |
| `Store entry missing for x@y` | The published version is not in the store | Re-publish with `knarr publish` |
| `No linked packages in this project` | `.knarr/state.json` has no links | Run `knarr add` to link packages |
| `Package is private` | The package has `"private": true` in package.json | Use `--private` flag: `knarr publish --private` |
