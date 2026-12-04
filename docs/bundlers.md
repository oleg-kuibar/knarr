# Bundler guide

Since Knarr copies real files into `node_modules/`, most bundlers pick up a push without any config. Vite, webpack and rspack are the exceptions: each needs the Knarr plugin.

## How detection works

```mermaid
sequenceDiagram
    box rgb(21,101,192) Knarr
        participant W as Knarr watch
    end
    box rgb(106,27,154) System
        participant FS as Filesystem
    end
    box rgb(0,131,143) Dev tooling
        participant B as Bundler
    end

    W->>FS: fs.copyFile() → node_modules/my-lib/dist/index.js
    FS->>B: inotify/FSEvents/ReadDirectoryChangesW
    B->>B: Detect mtime change on imported file
    B->>B: Re-transform module
    B->>B: Send HMR update to browser
```

When Knarr copies a file into `node_modules/`, it generates a real filesystem write event at that path. Bundlers watching imported files see the mtime change and rebuild.

## Vite

Vite pre-bundles dependencies with esbuild and caches the result. Changes to files in `node_modules/` won't be detected unless you tell Vite to skip pre-bundling for those packages.

### Vite plugin (auto-configured)

Knarr provides a Vite plugin that handles cache invalidation and dev server reloads automatically. It needs Vite 5.1 or newer, which is where `server.hot` arrived:

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import knarr from 'knarr/vite'

export default defineConfig({
  plugins: [knarr()],
})
```

> **Auto-injection:** Both `knarr add` and `knarr init` automatically add the Knarr Vite plugin to your config when they detect Vite, in the top-level `plugins` array of the config object you export. `knarr remove` removes it when the last Knarr-linked package is unlinked, deleting only the `knarr()` entry (its whole line when it has one) and the `knarr/vite` import. When Knarr cannot read your config with certainty, for example when a ternary picks which config object you export, it changes nothing and prints the reason and the edit for you to make by hand. You typically don't need to add it manually.

Knarr looks for `vite.config.*` first, then `astro.config.*`, `nuxt.config.*` and `vitest.config.*`. A Vitest-only project gets the plugin in `vitest.config.*` the same way, so `vitest --watch` reruns after a push. Astro and Nuxt run Vite from their own config, which Knarr does not rewrite. For those, `knarr add`, `knarr init` and `knarr doctor` print the edit to make:

```ts
// astro.config.mjs or nuxt.config.ts
import knarr from 'knarr/vite'

export default defineConfig({
  vite: { plugins: [knarr()] },
})
```

The plugin reads `.knarr/state.json` from the consumer root, not from Vite's `root`. It walks up from Vite's `root` to the first directory that has `.knarr/state.json` or a `package.json`. That covers Nuxt, which sets Vite's `root` to `app/`.

The plugin excludes every linked package from pre-bundling, with two exceptions. Vite cannot serve CommonJS as it is, and an `optimizeDeps.include` entry that names the package is your choice, so those packages stay pre-bundled. A push to a pre-bundled package restarts the dev server with a fresh pre-bundle. A push to any other linked package reloads the page. If you set `cacheDir`, where `knarr push` does not look for pre-bundles, the plugin makes Vite pre-bundle again on every start while a linked package is pre-bundled.

Excluding a linked package also stops Vite from scanning its imports, so the plugin adds each of the package's JavaScript `dependencies` to `optimizeDeps.include` as `linked-pkg > dep`. CommonJS dependencies (such as `prop-types`) then still get converted to ESM. CSS-only and types-only dependencies are skipped, because Vite can't pre-bundle them.

Server-side rendering (React Router, SvelteKit, Astro and other Vite SSR frameworks) would otherwise load a linked package with Node's own `import()`, which caches it until the server restarts. So the plugin adds every linked ESM package to `ssr.noExternal`, and Vite's SSR module runner loads it instead and re-evaluates it after a push. A package counts as ESM when its entry is a `.mjs` file, or when its `package.json` has `"type": "module"` and its entry is not `.cjs`. A CommonJS linked package stays external, because Vite's module runner cannot evaluate CommonJS. Restart the dev server to see its new code in server-rendered output.

The plugin logs only what you'd act on: which packages it excludes from pre-bundling, and when a push triggers a reload or restart. To see watcher setup details while debugging, use `knarr({ verbose: true })` or start Vite with `KNARR_VERBOSE=1`.

When `.knarr/state.json` exists but Knarr cannot trust it — corrupt, unreadable, or written by a newer Knarr — the plugin warns once and keeps watching the packages from its last good read (none, if the file is already bad when the server starts), instead of acting as if nothing were linked. Run `knarr doctor` to check the file. A missing `.knarr/state.json` still means nothing is linked, and says nothing. A single link whose package name or version Knarr cannot use is named in a warning and skipped, and the rest are watched.

The plugin restarts the dev server when the first `knarr add` creates `.knarr/state.json` while the server runs, and it keeps watching and reloading across that restart.

The plugin also adds `.knarr/` to `server.watch.ignored`, except `.knarr/state.json`. Vite otherwise watches every directory under the project root, and on Windows a watched directory can't be renamed, so `knarr restore` could not replace its backups while the dev server ran.

### Why a plugin?

Vite pre-bundles dependencies into `.vite/deps/` and caches the result. The Knarr Vite plugin watches `.knarr/state.json` for changes and triggers a full reload, or a restart for a pre-bundled package, when knarr pushes new files, ensuring the dev server always picks up the latest version.

### Pre-bundled linked packages (Angular, Storybook, `optimizeDeps.include`)

Some setups pre-bundle a linked package anyway: Angular's `ng serve`, which runs Vite with Angular's own config and caches under `.angular/cache/`, Storybook's Vite builder, which caches under `node_modules/.cache/storybook/`, and a Vite `optimizeDeps.include` or Vitest `test.deps.optimizer.*.include` that names the package. After each push, Knarr deletes every Vite dep-optimizer cache under `node_modules/.vite/`, `.angular/cache/` and `node_modules/.cache/storybook/` whose `_metadata.json` lists the pushed package, and counts each one in `cacheInvalidationCount`. The next start pre-bundles the package again, and the Knarr Vite plugin restarts a running Vite dev server for it. Caches that don't list the package stay.

A running `ng serve` keeps the old pre-bundle in memory, so restart it after a push to pick up JS changes. Styles from `angular.json#styles` update without a restart, so a reload that shows new CSS doesn't mean the JS is new.

### Polling fallback

Rare, but if the default filesystem watcher misses `node_modules` changes, fall back to polling:

```ts
export default defineConfig({
  server: {
    watch: {
      // Force polling (slower but guaranteed to work)
      usePolling: true,
      interval: 500,
    },
  },
  optimizeDeps: {
    exclude: ['my-lib'],
  },
})
```

You almost certainly don't need this.

## Tailwind CSS v4

Tailwind v4's Oxide scanner follows `.gitignore` rules, which means it skips `node_modules/` by default. When knarr pushes updated files into `node_modules/`, Tailwind won't see the new utility classes unless you explicitly register the package path with `@source`.

### Required setup

In your main CSS file, add an `@source` directive for each Knarr-linked package:

```css
@import "tailwindcss";
@source "../node_modules/@my-scope/my-pkg";
```

This tells Tailwind's scanner to walk that directory despite it being gitignored. Without it, classes used only in Knarr-linked packages will have no CSS rules.

> **Auto-injection:** `knarr add` automatically inserts the `@source` directive when it detects a Tailwind v4 CSS file (one containing `@import "tailwindcss"`). It goes after the last top-level `@import`, `@source` or `@plugin`, never inside an `@theme { }` block. `knarr remove` takes back only the line `knarr add` wrote, so an `@source` you added yourself stays. You typically don't need to add it manually.

### How it works

When knarr pushes and the Vite plugin detects the change, it:

1. Invalidates all CSS modules in Vite's module graph (clears cached transform results)
2. Clears the Vite disk cache
3. Sends a full-reload to the browser

On reload, Vite re-runs Tailwind's `transform` hook. The Oxide scanner incrementally re-walks all source directories (including `@source` paths), detects the new file mtimes from Knarr's injection, re-reads them, extracts the new utility candidates, and generates fresh CSS.

### Tailwind v3

Tailwind v3 uses a `content` array in `tailwind.config.js`. Add the package path there instead:

```js
module.exports = {
  content: [
    './src/**/*.{js,ts,jsx,tsx}',
    './node_modules/@my-scope/my-pkg/dist/**/*.js',
  ],
}
```

## Webpack

Webpack treats `node_modules` as immutable and keys each package by its `package.json` version, so `webpack --watch` and the dev server keep the old code after a push that doesn't bump the version. Add the Knarr webpack plugin to pick up pushes. rspack needs it too: its watcher ignores `node_modules` by default.

### Webpack plugin

Knarr provides a webpack plugin that handles cache invalidation and rebuild triggering for webpack and rspack. It needs webpack 5.59 or newer, which is where `snapshot.managedPaths` started accepting a `RegExp`, or rspack 0.5 or newer:

```js
// webpack.config.js
const { KnarrWebpackPlugin } = require('knarr/webpack')

module.exports = {
  plugins: [new KnarrWebpackPlugin()],
}
```

```ts
// rspack.config.ts
import { KnarrWebpackPlugin } from 'knarr/webpack'

export default {
  plugins: [new KnarrWebpackPlugin()],
}
```

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `root` | `string` | `compiler.options.context`, else `process.cwd()` | The project directory that holds `.knarr/state.json` and `node_modules`. Set it when the webpack `context` is not the consumer project root, for example a config that builds from a subdirectory. |

```js
new KnarrWebpackPlugin({ root: __dirname })
```

The plugin:

- Excludes linked package paths from webpack's `snapshot.managedPaths` so webpack doesn't cache them as "immutable node_modules", including packages you link after the dev server starts
- Makes webpack resolve linked packages again on every rebuild, so a push that changes a package's entry file is picked up (`module.unsafeCache` skips that for `node_modules`)
- With rspack's persistent cache, adds the linked packages to `cache.version`, so a cache written before the link is not reused
- Rebuilds the files webpack had already cached under a package you link while the dev server runs, which webpack keyed by that package's version and would otherwise serve unchanged
- Watches `.knarr/state.json` and linked package directories for changes, including the `.knarr/state.json` that the first `knarr add` creates
- Calls `compiler.watching.invalidate()` on change (200ms debounce)
- Adds linked package directories as `contextDependencies` so webpack tracks them
- With rspack, sets `watchOptions.ignored` to skip `.git` and `node_modules` except linked packages, when you haven't set `ignored` yourself. If you have, make sure it doesn't match the linked packages
- Falls back to polling in WebContainer environments (StackBlitz, etc.)
- Warns once through webpack's infrastructure logger, and keeps the packages from its last good read, when `.knarr/state.json` exists but cannot be trusted; run `knarr doctor` to check the file
- Warns about a link whose package name or version Knarr cannot use, naming it, and watches the rest

With rspack, the exclusion covers the packages linked when the compiler starts, and a package linked later is not rebuilt. rspack compiles `snapshot.managedPaths` natively at startup and its `NormalModule` has no `needBuild` hook, so link a package before starting the dev server, or restart it afterwards.

### Without the plugin

Without the plugin, `webpack --watch` and the dev server keep serving the old code after a push, until you bump the package version or restart. rspack's watcher doesn't see the push at all. `knarr push` clears the persistent caches of webpack (`node_modules/.cache`, and Next's `.next/cache` and `.next/dev/cache/webpack`) and rspack (`node_modules/.cache/rspack`), so a restart picks up the new code.

`knarr add`, `knarr use` and `knarr init` print the plugin lines when the webpack or rspack config does not have them, and `knarr doctor` warns. They do not edit the config.

## Next.js

`next dev` and `next build` run Turbopack by default and need no config. `next dev --webpack` runs webpack, which needs the Knarr webpack plugin to pick up a push while the server runs. Add it in `webpack(config)`, and add `turbopack: {}` so Turbopack still starts when you run it without `--webpack`:

```js
// next.config.mjs
import { KnarrWebpackPlugin } from 'knarr/webpack'

export default {
  turbopack: {},
  webpack(config) {
    config.plugins.push(new KnarrWebpackPlugin())
    return config
  },
}
```

Without the plugin, restart `next dev --webpack` after a push. The push clears `.next/dev/cache/webpack`, so the restart loads the new code.

## esbuild

No config needed. esbuild's watch mode polls for mtime changes:

```bash
esbuild src/index.ts --bundle --watch
```

## Turbopack

No config needed for Turbopack itself (see [Next.js](#nextjs) for `next dev --webpack`). Turbopack restricts file watching to the project root, which is why `npm link` (symlinks pointing outside) breaks. Since Knarr copies files _inside_ `node_modules/`, Turbopack sees them.

## Rollup

No config needed. Watch mode picks up mtime changes on resolved files:

```bash
rollup -c --watch
```

## Parcel

No config needed. Parcel's watcher sees the copied files, and `parcel build` reads them fresh.

## Metro (React Native, Expo)

No config needed. Metro does not follow symlinks out of the project, which is why `npm link` and `yarn link` break React Native apps. Knarr's copies are real files inside the project, so Metro resolves and watches them like any other dependency. Pushes, new files, new `exports` subpaths, and `knarr remove` reach a running Metro server without `--clear`, on npm and pnpm.

Metro resolves the `react-native` field before `main`, so keep it pointing at a file your package publishes.

## Test runners

| Runner | Config needed | Notes |
|---|---|---|
| Vitest | Knarr Vite plugin | Without it, `vitest --watch` keeps reporting results for the old code after a push. Add `knarr()` to `plugins` in `vitest.config.*`, or rely on `vite.config.*` when Vitest uses it. |
| Jest | None | Jest reads the copied files on each run, and its transform cache keys on file contents, so the next run uses the pushed code. |
| `node --watch` | None | Node restarts when an imported file changes. |

## TypeScript

`tsc --watch` and `tsc --noEmit` pick up changed `.d.ts` files. `tsc -b` (build mode) does not: its up-to-date check covers only the project's own inputs, so a type change in `node_modules` is invisible until something in the project changes. Use `tsc --noEmit` to type-check against a linked package, or run `tsc -b --force`.

## Summary

```mermaid
graph LR
    P[knarr push] --> FS[fs.copyFile]
    FS --> E1[mtime changes at<br/>node_modules/ path]
    E1 --> V[Vite*]
    E1 --> W[Webpack**]
    E1 --> ES[esbuild]
    E1 --> T[Turbopack]
    E1 --> R[Rollup]

    style P fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style FS fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style E1 fill:#00838f,stroke:#4dd0e1,color:#e0f2f1
    style V fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style W fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style ES fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style T fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style R fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
```

*Vite requires the Knarr plugin (auto-injected by `knarr add`/`knarr init`). Webpack and rspack need the Knarr webpack plugin for watch mode and the dev server to pick up a push. Everything else works without changes.*

| Bundler | Config needed | Why it works |
|---|---|---|
| Vite | Knarr plugin (auto-injected) | Plugin triggers reload on push |
| Webpack | Knarr plugin | Plugin excludes linked packages from the immutable `node_modules` snapshot and rebuilds on push |
| rspack | Knarr plugin | Same plugin; it also stops rspack's watcher from ignoring linked packages |
| Next.js `--webpack` | Knarr plugin in `webpack(config)` | Same as Webpack |
| esbuild | None | Poll-based watch sees mtime changes |
| Turbopack | None | Files are inside project root |
| Rollup | None | Watch mode tracks resolved files |
| Parcel | None | Watcher sees the copied files |
| Metro | None | Files are real and inside the project |
