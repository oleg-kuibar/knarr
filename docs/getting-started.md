# Getting started

Knarr's shortest path is `knarr use`: run it in the app, point it at the local package, and knarr publishes + links the package in one step.

## Install

Knarr requires Node.js 22.22.2+, 24.15+, or 26+ (`knarr doctor` checks this).

```bash
pnpm add -g knarr

# or use it one time without installing globally
npx knarr use ../my-lib
```

> **Tip:** Running `knarr` with no arguments in a terminal shows an interactive menu where you can select the command you want to run.

## 1. Link a local package into your app

```bash
cd my-app
npx knarr use ../my-lib
npx knarr use ../my-lib --yes        # run detected build automatically
npx knarr use ../my-lib --skip-build # use already-built output
```

This command:

1. Reads `../my-lib/package.json` and infers the package name
2. Detects the package build command and asks before running it
3. Publishes the built package files to `~/.knarr/store/`
4. Initializes `.knarr/` in the app if needed
5. Copies the package into `my-app/node_modules/`
6. Records the link so future `knarr push` and `knarr dev` runs know where to update

`knarr use` is equivalent to:

```bash
cd ../my-lib
knarr publish

cd ../my-app
knarr add my-lib
```

## 2. Start the continuous dev loop

```bash
cd ../my-lib
knarr dev
```

`knarr dev` auto-detects your build command from `package.json` scripts and enters watch mode. Each change is coalesced, rebuilt, published, and pushed to every app that has the package linked.

If Knarr is not installed globally, run `npx knarr dev` instead.

```mermaid
graph LR
    A[Edit package] --> B[Build]
    B --> C[Publish to store]
    C --> D[Copy changed files]
    D --> E[Consumer bundler updates]

    style A fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style B fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style C fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style D fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style E fill:#00838f,stroke:#4dd0e1,color:#e0f2f1
```

For explicit control:

```bash
knarr push --watch --build "pnpm build"
knarr push --watch --skip-build
```

## 3. Use explicit publish/add when you need it

Use `publish` and `add` separately when you want to publish once, pin a version, or link something that is already in the store:

```bash
cd my-lib
pnpm build
knarr publish

cd ../my-app
knarr add my-lib
knarr add @scope/my-lib@1.2.3
knarr add my-lib --from ../my-lib
```

## 4. After `npm install`

Running `npm install`, `pnpm install`, `yarn install`, or `bun install` can wipe `node_modules/` overrides. Get them back:

```bash
knarr restore
```

Plain installs do this automatically: `knarr use` adds a `postinstall` hook that re-applies your links, even if you only ran Knarr through `npx`. Teammates without Knarr aren't affected. `npm install <pkg>` skips that hook, so run `knarr restore` after adding a package if a link disappears. See the [FAQ](faq.md#what-happens-when-i-run-npm-install--pnpm-install) for details.

## 5. Clean up

When you're done with local development:

```bash
knarr remove my-lib
```

This removes the Knarr link and restores the original npm-installed version if one was backed up.

## Upgrading from 0.3

Knarr 1.0 reads the store, `.knarr/state.json`, `~/.knarr/consumers.json` and the `postinstall` hook that 0.3.x wrote, so existing links keep working. The [CHANGELOG](../CHANGELOG.md) lists every breaking change under 1.0.0 → Breaking. In practice:

1. Install the new version: `npm install -g knarr@latest`, or bump `knarr` in your `devDependencies`. A Vite app set up by 0.3.x has `knarr` as a devDependency for the `knarr/vite` plugin; move it to `^1.0.0` too.
2. Run `knarr push` in each library, or `knarr update` in each app, before your next `npm install`. That rewrites `.knarr/restore.cjs` for links 0.3.x made, so the `postinstall` hook runs 1.0.
3. Update scripts that parse `--json`. Keys holding counts now end in `Count` and lists of package names end in `Packages` (for example `binLinks` → `binLinkCount`, `publish`'s `skipped` → `unchanged`), every key is present on every path, and `dev`/`push --watch` print NDJSON. [Commands](commands.md) documents each shape.
4. Fix scripts that pass flags Knarr does not list, such as `remove --force`. Unknown flags now exit 1 instead of being ignored. `knarr remove` of a package that isn't linked exits 0.
5. Fix missing entry points. A `main`, `module`, `types`, `exports` or `bin` path that isn't in the published files now stops `publish`, `push`, `use` and `add --from`, and makes `knarr check` exit 1. Pass `--no-check` to publish anyway.
6. Use Vite 5.1 or newer with `knarr/vite`, and webpack 5.59 or newer with `knarr/webpack`.
7. If you call the programmatic API: `readConsumerState()` returns `{ state, reliable }`, `getLink()` is gone, `PublishResult.skipped` is `unchanged`, and internal helpers such as `normalizePath` and `restoreBackup` are no longer exported. See [Programmatic API](api.md).

## Migrating from yalc

```bash
cd my-app
npx knarr migrate
npx knarr use ../my-lib

cd ../my-lib
knarr dev
```

See [Migrating from yalc](migrating-from-yalc.md) for the full guide.

## Try it for real

The [examples/](../examples/) folder has a working setup: two library packages, one app each for npm, pnpm (Vite), Yarn 4 and Bun, and a pnpm monorepo with a Vite app and a Node.js app.

## Next

- [Commands](commands.md) - every flag
- [How It Works](how-it-works.md) - store format, injection, copies
- [Bundler Guide](bundlers.md) - Vite, Webpack, esbuild setup
