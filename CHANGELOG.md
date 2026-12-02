# Changelog

## 1.0.0-canary.9

Tenth 1.0 release candidate, published under the `canary` dist-tag. It fixes what a six-hour bug hunt found in canary.8. Killed and concurrent commands no longer lose a build, a backup or a link. Knarr does not write or delete through links that leave the project. `remove` and `reset` touch only packages Knarr linked. Linking works in workspace members that share an installed copy. `pnpm-workspace.yaml` is read as YAML. Running Vite, webpack and rspack processes pick up a push that changes a package's entry file, and linked CommonJS packages work in Vite. A corrupt registry, and arguments a command would ignore, now exit 1.

### Fixes

- `knarr rollback --dry-run` previews the push of the build it would restore, and says "would restore". It previewed the current build, reported that build's ID in `pushSummary`, and printed "Restored".
- `knarr rollback` takes the same store lock as `knarr publish` and swaps the whole entry the same way. The two could run at once; on Windows the publish then failed with `EPERM` and its build was lost. A rollback that was killed left a `.restore-old-*` directory that `knarr clean` never removed; `clean` now removes those too. A publish or rollback that was killed between the two renames of a swap is undone by the next one, so the current build and its history come back.
- On Windows, publishing and rolling back retry when another process holds a file in the store entry open, instead of failing with `EPERM`. A build that cannot be kept in history now gives a warning; it was dropped silently.
- `knarr publish` and `knarr push` store the package again when its store entry has no files. They said "already up to date", so an entry damaged by a failed rollback could not be repaired.
- Knarr works in workspace members whose `node_modules/<package>` links into the workspace root's store, as isolated pnpm and Bun installs and Yarn's `pnpm` linker set up. `add` refused them. Members that share one installed copy share the linked build: the original returns when the last linked member removes it, and `remove` warns when another member still links the copy. Two members can no longer change one installed copy at the same time.
- `knarr add` registers the project before it records the link, so an `add` that is killed in between no longer leaves a link that pushes never reach.
- `knarr dev --all` no longer runs two builds of one package at the same time, which could push a half-written build, when a save lands while a cascade builds that package.
- `knarr dev --all` and `push --all` follow `optionalDependencies`, `peerDependencies` and dependencies through private workspace packages, so dependents reached that way are rebuilt and pushed after what they depend on. A package that lists itself no longer counts as a dependency cycle.
- Closing one `startWatcher()` watcher no longer kills builds it did not start, and Ctrl+C during a watch build no longer reports that build as failed.
- On Windows, two Knarr commands that touch the same package or project at once no longer fail now and then with `EPERM: operation not permitted, mkdir ...lk`.
- `knarr update` and `knarr add` use the version that was last published or rolled back. They compared the original publish times, so `update` undid a rollback of an older version, and publishing an older version again unchanged had no effect.
- A publish or rollback during `add`, `update`, `restore` or `push` no longer leaves a mix of two builds in `node_modules`. The copy starts over, and the link records the build that was copied.
- `knarr clean` keeps an entry that is published or linked while it runs, and a `clean` that is killed partway no longer leaves half an entry in the store.
- `knarr remove` cleans up after a `knarr add` that was killed before it recorded the link, and puts the original package back. It said there was nothing to remove. Config entries such an `add` wrote are not recorded, so `remove` asks you to check them.
- A package directory left empty by a killed `add`, `restore` or `remove` no longer replaces the backup of the original package, also when the original was a link. Files you put in such a directory without a `package.json` still count as yours and are backed up. A `remove` that was killed before it recreated the original package's bins finishes the job on the next run.
- `knarr remove` and `knarr reset` no longer delete a package they did not link, or the only copy of the original. In a pnpm or Yarn `pnpm`-linker project, `remove` could delete another version that a transitive dependency uses. `reset` after a killed `add` deleted the backup. `remove` in one workspace member deleted the copy another member still used. `remove` deleted a file you put in the package's place.
- `knarr remove` puts the original back when the package directory holds only empty directories, when the original was a link to an empty or deleted directory, and after a delete that stopped partway. `add` works over a link whose target is gone.
- `knarr remove --all` and `knarr reset` also clean up after a `knarr add` that was killed.
- `knarr remove --dry-run` previews the restore of a backup that an interrupted replacement left aside.
- `knarr restore` and `knarr update` register the project for pushes again, once they have re-injected a package, when `consumers.json` was lost or the project was moved or copied. A registry that cannot be written gives a warning.
- `knarr push` and `knarr update` rewrite `.knarr/restore.cjs` when they first update a link made by 0.3.x. The old script ran the old Knarr on the next install, which did not know the new marker and backed up its own copy over the original.
- The current build no longer also appears in its own history after you republish an earlier build.
- Knarr no longer follows links out of the project when it writes or deletes. A linked directory or file inside an injected package is replaced by a real copy; a push used to write the build into whatever it pointed at. `remove` and `restore` refuse a package whose scope directory links outside `node_modules`, as `add` already did. A `.knarr` or `.knarr/backups` that links outside the project is refused, a Next.js or webpack cache reached through such a link is left alone with a warning, and a bin that links outside its package keeps its file mode.
- A bin entry that is not a path, or whose file is missing, no longer makes `add` and `push` fail.
- A linked CommonJS package works in the Vite dev server. The Vite plugin excluded it from pre-bundling, so the browser got raw `exports` and the app did not load.
- The Vite plugin leaves a linked package that `optimizeDeps.include` names pre-bundled, and a push to a pre-bundled package restarts the dev server with a fresh pre-bundle. Pushes to such packages were not picked up.
- A push that changes a linked package's entry file reaches the page in a running Vite dev server. Importers kept the old path until a restart.
- The Vite plugin picks up a `knarr add` that runs while the dev server starts, and a first `knarr add` in a project without `.knarr/`. The file watcher could miss both.
- A file watcher error, such as Windows `EBUSY` during a push, is logged instead of ending the Vite dev server.
- A push that changes a linked package's entry file reaches a running webpack with the Knarr plugin. webpack kept the old entry file until a restart.
- rspack 2 with its persistent cache builds the linked package after `knarr add`. It kept serving the original package, which it had cached before the link, also after a restart.
- `knarr push` clears rspack's persistent cache, and recognises `webpack.config.mjs`, `.cjs`, `.mts` and `.cts`.
- `knarr add`, `knarr use`, `knarr init` and `knarr doctor` ask for the Knarr plugin in webpack and rspack projects. `init` said no config was needed. `add` no longer prints the Astro or Nuxt lines when the plugin is already there, and lists manual plugin lines in `--json` output.
- `pnpm-workspace.yaml` is read as YAML. Lists at the key's indent, comments after keys, quoted keys, flow collections, anchors, `catalogs.default`, and package globs with braces, classes or a trailing slash are followed as pnpm follows them. Knarr skipped those packages and catalogs, and said `push --all` was done.
- `workspace:../path` dependencies are published with the version of the package at that path. The store copy kept `../path`, which installs cannot resolve.
- `knarr push`, `knarr rollback` and `knarr dev --dry-run` exit 1 when `consumers.json` is corrupt or a newer Knarr wrote it. `push` and `rollback` said no consumers were registered and exited 0, so linked projects silently kept the old build. A failed push under `--watch --dry-run` or `dev --dry-run` now exits 1 too.
- `knarr migrate` changes nothing and exits 1 when `yalc.lock` or `package.json` cannot be parsed. It deleted `.yalc/` and `yalc.lock`, and with them the version ranges to restore. It also warns when `yalc.lock` records no range for a package, and its next steps start with the install that puts restored ranges back in `node_modules/`.
- A flag without its value (`--build-id=`), an empty argument and an argument a command does not take are usage errors and exit 1. They were ignored, so `knarr reset my-lib --yes` reset every link and `rollback --build-id="$UNSET"` ran the default. `knarr toString` is an unknown command; it exited 0.
- Prompts and `--verbose` logs go to stderr, also under `--json`, where verbose logs were dropped and stacks and prompts landed on stdout.
- `knarr list | head -1` no longer ends in an `EPIPE` crash.
- `--dry-run` on a library that is not built yet previews the build and the link. `add`, `use` and `publish` failed on entry points the skipped build would create, and `add --from` previewed the files of the old build in the store.
- `knarr init --json` lists the bundler config lines it could not add in `nextSteps`. The `cd` command in the `nextSteps` of `add` and `use` runs as printed: it is quoted where a shell needs it, uses `npx knarr` when `knarr` is not on PATH, and points at the workspace root for a workspace package.
- A command that waits more than two seconds for another Knarr process says so.
- A file that becomes executable without a content change is published and pushed.
- JSON files that start with a byte order mark are read. Publishing such a `package.json` failed.
- The API's `historyLimit` must be a whole number of 0 or more. `NaN` deleted every earlier build, and `-1` turned pruning off.
- `publish()` with a relative directory records the absolute source path, so a later `add` or `status` run elsewhere finds the source.
- `addLink()` and `registerConsumer()` refuse names and versions that no package can have. They wrote a `state.json` or `consumers.json` that Knarr then refused to read.
- Publishing fails when the version ends like a temporary store directory, such as `1.0.0-beta.old-1700000000000`. The entry was hidden, and `clean` could delete it.
- A publish that fails while it copies, such as on a full disk, reports that error and removes what it copied.
- `knarr add`, `init` and `doctor --fix` leave a Vite config that already uses the name `knarr` alone and say so. They added a second `knarr` import, and Vite no longer started.
- A library whose `dependencies` or `peerDependencies` is not an object of strings no longer crashes `add` or `publish`, or makes `add` install a package named `0`.
- Knarr keeps the file mode of a `package.json`, `.gitignore` or config file it edits. It reset the mode to the default.
- Relative symlinks inside an installed package stay relative in its backup and after `knarr remove`. They became absolute links to the place the package was copied from.
- Closing the terminal stops the builds of `knarr dev` and `push --watch`, as Ctrl+C does.
- A `consumers.json` that is not JSON is reported without printing part of its content.
- `knarr remove` restores the installed package when npm's `install-strategy=linked` or Deno links `node_modules/<pkg>` into its own store. The backup was a copy of the link, so the linked build stayed and the installed files were lost.

## 1.0.0-canary.8

Ninth 1.0 release candidate, published under the `canary` dist-tag. It fixes what a battle test across stacks found in canary.7. Vite works through Astro, Nuxt, Vitest and SvelteKit configs, and SSR frameworks render pushed code without a restart. A push clears the Vite, Angular, Storybook and `next dev --webpack` caches that kept old code. Webpack and rspack watch mode pick up pushes. `add` installs knarr and missing dependencies at the right version without destroying other links, and leaves `vite.config.*` alone when that install fails. `dev --all` rebuilds dependents in dependency order. `migrate` restores the version yalc replaced. Deno projects get a warning when Deno will not read the linked package.

### Documentation

- `docs/bundlers.md` covers Metro (React Native and Expo), Parcel, test runners and TypeScript build mode. Metro, Parcel and Jest need no config. Vitest needs the Knarr Vite plugin, and `tsc -b` does not see type changes in `node_modules`.

### Fixes

- `knarr add`, `knarr use` and `knarr init` install knarr before they add the Vite plugin, and leave `vite.config.*` alone when the install fails. A failed install left the config importing `knarr/vite`, so the dev server would not start, and the command still printed that the plugin was added. Now it prints the manual steps instead. `knarr doctor --fix` adds the plugin only when knarr is already installed, and otherwise gives the install command, because an install it ran could remove linked packages that `package.json` does not declare.
- `knarr push` clears Storybook's Vite pre-bundle under `node_modules/.cache/storybook/` when it lists the pushed package. Storybook kept serving the pre-push code until you deleted that cache by hand.
- `knarr add` and `knarr use` warn when the project's `deno.json` or `deno.jsonc` sets `"nodeModulesDir"` to `"auto"` or `"none"`. Deno then reads npm packages from its own cache, so the link printed "Linked" but `deno run` still loaded the registry copy.
- `knarr add`, `knarr use` and `knarr init` configure a Vite config that holds a ternary inside an option, such as the SvelteKit scaffold's `runes` callback or `build: { sourcemap: process.env.CI ? false : true }`. Only a ternary that picks the config object itself, as the `defineConfig` argument, its callback body or the exported expression, still makes Knarr print manual instructions. When it does, `add` and `use` now say why, as `init` and `remove` do. `knarr remove` refuses the configs `add` refuses, and deletes only the `knarr()` entry (its whole line when it has one) and the `knarr/vite` import instead of reflowing the `plugins` array and the blank lines around the import. `add` no longer inserts a blank line after the import it adds below your own imports. (#168)
- Astro, Nuxt and Vitest-only consumers now get Vite plugin support. Knarr recognised Vite only through `vite.config.*`, so these projects got no plugin and no instructions, and `knarr doctor` said "No bundler config detected". `knarr add`, `knarr use`, `knarr init` and `knarr remove` now handle `vitest.config.*` like `vite.config.*`. For `astro.config.*` and `nuxt.config.*`, they print the `vite: { plugins: [knarr()] }` edit instead of rewriting the config, and `knarr doctor` names the framework and checks for the plugin.
- The Vite plugin finds `.knarr/state.json` and `node_modules` by walking up from Vite's `root` to the first directory with `.knarr/state.json` or a `package.json`. Under Nuxt, whose Vite `root` is `app/`, the plugin looked for `app/.knarr/state.json`, found nothing, and did nothing, with no warning.
- `knarr push` now clears Vite pre-bundles that hold the pushed package. Angular's `ng serve` pre-bundles linked packages into `.angular/cache/`, and a Vite `optimizeDeps.include` or Vitest `test.deps.optimizer.*.include` that names the package puts it in `node_modules/.vite/`. Both kept serving pre-push code, even after a restart, and `push --json` reported `cacheInvalidationCount: 0`. Knarr now removes each dep-optimizer cache whose `_metadata.json` lists the package or one of its subpaths, and counts it. A running `ng serve` still needs a restart after a push to pick up JS changes.
- Vite SSR frameworks now render a linked package's pushed code without a dev server restart. Vite externalizes packages in `node_modules/` for SSR, so Node's own module cache kept the first version of a Knarr-linked package and the server-rendered HTML stayed stale while the browser got the new code. The Vite plugin now adds linked ESM packages to `ssr.noExternal`, so Vite's SSR module runner loads them and re-evaluates them after each push. CommonJS linked packages stay external, because the module runner cannot evaluate CommonJS, and still need a restart for SSR. (#166)
- The Vite plugin prints "Excluding from pre-bundling" once instead of once per environment, as in Nuxt's client and server builds. (#170)
- Linking over an installed package removes the directories its stale files leave empty. Linking a library over a registry copy of `expo-status-bar` left empty `android/`, `ios/` and `plugin/build/` folders behind.
- The first `knarr add` or `knarr use` in a project whose `package.json` already has a `postinstall` script prints the "Existing postinstall script found" warning once instead of twice.
- `--debounce` and `--cooldown` now exit 1 with a message that names the flag when the value is not a whole number of milliseconds, 0 or more. `abc`, `-5` and `1.5` were accepted before, and `push` and `dev` ran with the defaults or a negative delay.
- `push --watch` and `dev` on a private package now exit 1 instead of watching a package that can never publish, and the failed-initial-push warning no longer ends in a double period.
- A `package.json` that is not valid JSON now names the file and says to fix the JSON, in every command that reads one. `knarr use` printed only the parser message before.
- A file at `.knarr` now gives an error that names the path and says to delete or rename it, not a raw `EEXIST`.
- `knarr check` and the pre-flight before `knarr publish`, `knarr push`, `knarr add --from` and `knarr use` now check entry points against the files `npm pack` publishes, not the package directory. `main: "./src/index.js"` next to `files: ["dist"]` passed, and the consumer then got `ERR_MODULE_NOT_FOUND`; a `types` that `files` left out passed the same way. Both now fail with the field and the path. The top-level `react-native` field is checked too, when it is a string, because Metro prefers it over `main`. The message for a missing path now reads "which is not in the published files" instead of "which does not exist".
- `knarr push` now also clears the webpack cache that `next dev --webpack` keeps in `.next/dev/cache/webpack`, so a restarted dev server serves the pushed code. To pick up pushes without a restart, add `KnarrWebpackPlugin` in `next.config`'s `webpack(config)` (see the bundler guide).
- `KnarrWebpackPlugin` now works in rspack watch mode and `rspack serve`. rspack's watcher ignored all of `node_modules`, so a push never triggered a rebuild. The plugin now ignores `node_modules` except linked packages, unless you set `watchOptions.ignored` yourself.
- The bundler guide no longer says plain webpack picks up pushes on its own. Webpack and rspack need `KnarrWebpackPlugin` for watch mode and the dev server.
- `knarr migrate` restores the range yalc replaced (`yalc.lock`'s `replaced`) instead of deleting the dependency from `package.json`. A `replaced` value that is not a plain version range or dist-tag is ignored with a warning, and the entry is removed as before.
- `knarr migrate` removes `node_modules/<package>` links into `.yalc/` instead of leaving them dangling after `.yalc/` is deleted.
- `knarr migrate --dry-run` no longer asks for `--yes` without a TTY.
- `knarr dev --all` rebuilds a changed package's dependents once each, in dependency order. It walked direct dependents one at a time, so in a workspace where `ui` depends on `core` and `utils`, and `utils` on `core`, a save in `core` built `ui` against the old `utils` and then built `ui` again.
- A dependency cycle error names the cycle itself (`Dependency cycle detected: @bt/core → @bt/utils → @bt/core`) and prints once. It listed every package that depended on the cycle, and `push --all` and `dev --all` printed it twice. `CycleError.cycle` holds that path, first node repeated at the end.
- The startup build under `dev --all` and `push --all --watch` prefixes every line with its package name, as later watch cycles do, and names each package it skips because a dependency failed to build. Build result lines (`Build succeeded`, `Build failed with code 2`) carry the prefix in every watch cycle.
- The Vite plugin now gives a pushed package a fresh import URL on pnpm, Yarn's pnpm linker and Bun, so the reload after `knarr push` shows the new code instead of the browser's cached copy.
- On Windows, `knarr restore` and the postinstall restore no longer fail with `EPERM` while a Vite dev server runs. The Vite plugin keeps Vite's file watcher out of `.knarr/`, except `state.json`.
- `--dry-run` no longer lists `Invalidate cache (1): .` when the consumer has no bundler cache. It lists each cache directory a real run would remove, and nothing otherwise.
- The README, FAQ and troubleshooting guide now match what Knarr does: `add` can install `knarr` as a devDependency and a linked library's missing dependencies, npm records `"hasInstallScript": true` for the restore hook, Yarn 4 with the pnpm linker skips the hook after `node_modules/` is deleted and hides its warning, and under pnpm Knarr does create `node_modules/<pkg>` when it is missing.
- `knarr rollback` finds the history of a package that publishes from `publishConfig.directory`. It read the name and version from the root `package.json`, while publish stores the package under the name and version in the publish directory's `package.json`, so rollback reported "No build history available" for every such package.
- A `knarr push` (or a watch-mode push) and a `knarr remove` of the same package in the same project no longer interleave. Before, the push could copy the linked package back over the original that `remove` had just restored, or `remove` could fail halfway through a push's copy and leave a half-deleted package that `state.json` still listed. Each now waits for the other to finish on that package. A push that reaches a project after `remove` dropped the link reports it `skipped` instead of `updated`.
- `knarr status`, `knarr explain` and `knarr doctor` now flag a linked package whose installed copy the package manager replaced, for example after `npm ci`, instead of reporting it healthy. They report the replaced copy like a missing one and suggest `knarr restore`. `status` also checks the resolved pnpm and Yarn target rather than `node_modules/<name>`.
- `knarr add` and `knarr init` install the Vite plugin's `knarr` devDependency at the version that is running, as `knarr@<version>`. They installed plain `knarr`, which resolves to npm's `latest` tag, so a project set up by a 1.0 canary got the 0.3.2 Vite plugin instead of the one that matches its CLI.
  They skip the install when the project already declares `knarr` and has that version installed.
- `knarr add` installs a linked package's missing dependencies at the range the package declares, as `left-pad@^1.0.0`. It installed them by bare name, so they resolved to `latest` even when the package needed an older major.
- `knarr add` no longer fetches a missing dependency from the registry when it is a local package in the Knarr store or a member of the library's workspace. It prints the `knarr add` command that links it instead. A dependency whose range uses a protocol such as `workspace:`, `file:`, `npm:` or a git URL is reported for you to install yourself, and is never passed to the package manager.
- `knarr add --json` reports each missing dependency in a new `missingDependencies` list with its range and what happened to it. It skipped them without a word before, and with `--yes` it installs them while stdout stays one JSON document.
- `knarr add` no longer destroys the project's other links when it installs a missing dependency. `npm install` removes every package that is not in `package.json`, Knarr's injected copies included, and skips the `postinstall` that would put them back. Knarr now re-applies the other links after the install.
- `knarr add` and `knarr use` print the manual step for a bundler or Tailwind config they can't rewrite as a warning, so `--json` keeps it on stderr, and list it in `nextSteps`. Under `--json` the hint was dropped, and nothing said the config was left unchanged.
- `knarr status`, `knarr explain` and `knarr doctor` now report files deleted from or edited in a linked package's installed copy, instead of reporting it healthy. They compare the copy with the store entry the link records, the same way `knarr restore` does, and name the first few paths. Extra files that `knarr restore` would remove are reported too, but a nested `node_modules` is never read. A file that cannot be read is reported as `cannot compare with the store` instead of stopping the command.
- A file renamed only by case, such as `Button.js` to `button.js`, no longer disappears from the consumer's copy on Windows and macOS. Push and restore now remove files that left the package before they copy, so the copy keeps the new name.
- `knarr add`, `knarr use`, `knarr update` and `knarr restore` take the same per-package lock, so none of them copies a package back over the original that a concurrent `remove` restored, or interleaves its copy with a push. `update` and `restore` skip a package whose link `remove` dropped while they waited.

## 1.0.0-canary.7

Eighth 1.0 release candidate, published under the `canary` dist-tag. It settles the surface that 1.0 freezes. The `--json` keys follow one naming rule, `readConsumerState()` says when it can't trust the state file, a missing entry point stops a publish, the public API is trimmed to what `docs/api.md` documents, `doPushAll()` returns what it pushed, `doctor --fix` no longer reports a failed repair as done, a failed command runs its cleanup before it exits 1, an error's suggestion prints on stderr where `--json` keeps it, the NDJSON stream carries only `push` events, and the Vite and Webpack plugins reload reliably after a link, including in WebContainers.

### Breaking

- The `knarr` entry point no longer exports `captureHistory`, `pruneHistory`, `clearHistory`, `restoreBackup` or the `ConsumersRegistry` type. ADR 0005 freezes the programmatic API at 1.0, so these go now rather than in a later major. `captureHistory` and `pruneHistory` stay internal to the publish and rollback paths, which already apply the history limit; calling `captureHistory` on its own moved a live store directory without the atomic swap that makes it safe. `clearHistory` and `restoreBackup` had no callers and are deleted. Putting a backup back has no programmatic replacement; `knarr remove` does it, and `removeInjected` drops the injected copy without restoring. The remaining history and injection exports are unchanged.
- `WatchOptions.awaitWriteFinish` is gone. It passed a chokidar option straight through, had no `package.json#knarr` field and no CLI flag, and nothing set it. Watch mode still turns `awaitWriteFinish` on by itself when it watches output directories with no build command.
- `knarr` exports an explicit list of types instead of everything in `src/types.ts`, so a type added there is no longer published by accident. The list is `ConfigEdit`, `ConsumerState`, `ConsumerStateRead`, `HistoryEntry`, `KnarrMeta`, `LinkEntry`, `OwnRecord`, `PackageJson`, `PackageManager`, `StoreEntry`, `UnreliableStateReason` and `WatchOptions`. `OwnRecord`, `PackageJson`, `ConsumerState.version` and `KnarrMeta.schemaVersion` are documented as internal details and carry no stability promise.
- The `vite` peer floor is now `>=5.1.0` and the `webpack` peer floor is now `>=5.59.0`. The Vite plugin calls `server.hot.send`, and `ViteDevServer.hot` arrived in Vite 5.1.0. The webpack plugin puts a `RegExp` in `snapshot.managedPaths`, which webpack accepted only from 5.59.0. Both floors were too low to run the plugins. The `@rspack/core` floor stays at `>=0.5.0`.
- The programmatic `readConsumerState()` now returns a `ConsumerStateRead`, `{ state, reliable: true }` or `{ state, reliable: false, reason }`, instead of a bare `ConsumerState`. The form that dropped the reason is gone, because a dropped reason reads as "nothing linked", which is how both of this release's `add` and `push` bugs got in. Replace `const state = await readConsumerState(dir)` with `const { state } = await readConsumerState(dir)`, and check `reliable` wherever a missing link would change what your code does. `readConsumerStateSafe()` is renamed to `readConsumerState()` and returns the same shape, so code that called it only needs the new name.
- The programmatic `getLink()` is removed. It read the state lossily and had no way to report an unreadable file. Read one link with `(await readConsumerState(dir)).state.links[name] ?? null` after checking `reliable`.
- A `main`, `module`, `types`, `typings`, `exports` or `bin` target that does not exist on disk is now a pre-flight error, not a warning. `knarr check` exits 1 for it, and `knarr publish`, `knarr push`, `knarr add --from` and `knarr use` stop before anything reaches the store and list the issues. Every one of those commands takes `--no-check` to publish anyway. A package that published while its entry points pointed nowhere now fails, which is the point: the consumer got a copy it could not import.
- `knarr check` exits 1 whenever an issue has severity `error`. It exited 0 for a missing entry point because every path check was a warning, so the command passed a package that no consumer could import.

After 1.0 the `--json` output of every command is a stability contract (`docs/adr/0005-stability-policy-for-1-0.md`), so these keys are renamed now, while renaming them is still free. A noun key that holds a count ends in `Count`, a key that holds a list of package names ends in `Packages`, and no plural noun holds a count. A key named by a verb, such as `pushed`, `updated` or `restored`, always holds a count.

- `knarr publish --recursive --json` renames `packages` to `packageCount`. The key held a count, not the list of packages its name promised.
- `knarr push --all --json` renames `packages` to `packageCount`, `failed` to `failedPackages` and `skipped` to `skippedPackages`, so each name says whether it holds a count or a list of package names. `pushed` is unchanged.
- `knarr push --json` and `knarr dev --json` rename the push summary's `consumers` to `consumerCount`, `updatedConsumers` to `updatedConsumerCount`, `failedConsumers` to `failedConsumerCount`, `skippedConsumers` to `skippedConsumerCount`, `binLinks` to `binLinkCount` and `cacheInvalidations` to `cacheInvalidationCount`, and every summary now carries `event: "push"`. The last two are renamed on each `consumerResults` entry too. In watch mode each line of NDJSON is one such summary, so a reader switches on `event` instead of guessing a line's kind from its other keys. The same summary reaches `knarr rollback --json` under `pushSummary` and `knarr push --all --json` under `summaries`. The programmatic `PushSummary` and `PushConsumerResult` types change with them.
- `knarr add --json` and `knarr use --json` rename `binLinks` to `binLinkCount`. The programmatic `InjectResult` that `inject()` resolves with renames `binLinks` to `binLinkCount` and `cacheInvalidations` to `cacheInvalidationCount`.
- `knarr publish --json` renames the boolean `skipped` to `unchanged`, and `knarr rollback --json` renames the boolean `pushed` to `pushSucceeded`, because `skipped` and `pushed` are counts in `publish -r` and `push --all`. The programmatic `PublishResult.skipped` is now `PublishResult.unchanged`.
- `knarr clean --json` renames `removedConsumers` to `removedConsumerCount`, `removedPackages` to `removedPackageCount`, `removedEntries` to `removedEntryCount` and `removedOrphans` to `removedOrphanCount`. `removedPackages` held a count here and a list of package names in `knarr remove --json`, so one key name promised two different types. `reclaimedBytes` keeps its name, which says its unit. The programmatic `cleanStaleConsumers()` renames all four fields it resolves with, `removedMissingLinks` to `removedMissingLinkCount` and `skippedUnreliableConsumers` to `skippedUnreliableConsumerCount` included.
- `knarr doctor --json` renames `failures` to `failureCount`, `warnings` to `warningCount`, `plannedFixes` to `plannedFixCount`, and the document's top-level `fixed` to `fixedCount`, which held a count beside the `fixed` boolean of each entry in `results`. The programmatic `DoctorDiagnostics` type changes with it.
- `knarr doctor --json` counts only the checks still unresolved in `failureCount` and `warningCount`. They counted warnings that `--fix` had just repaired, so a first `--fix` on a fresh project reported 4 fixes and 7 warnings for the same 4 problems, and the human summary said "no critical issues" about work it had already done. A repaired check is now reported in `fixedCount` alone. `doctor` also reports one `Consumer state` check instead of two when `--fix` creates the missing `state.json`, where it used to add "No packages linked" beside the warning it had just fixed.
- `knarr remove --json` renames `removed` to `removedPackages` and `failed` to `failedPackages`.
- `knarr remove <package>` on a package that is not linked now says there is nothing to remove and exits 0, where it printed an error and exited 1. Removing the same package twice ends the same way as removing it once, so a teardown script no longer has to know whether the link survived. `remove --force` is gone, because skipping that one error was all it did, and Knarr now reports it as an unknown flag and exits 1. Drop it from any script that passes it.
- `knarr list --store --json` renames each entry's `consumers` to `consumerCount`.
- `knarr list --store --history` exits 1 and names the conflict. It used to list the store and ignore `--history` without a word.

### Changes

- A command that stops on something you can fix, such as a missing `package.json`, an incompatible package manager, a failed build or a prompt with no terminal, now ends the command and lets the CLI exit 1 instead of exiting the process on the spot. Cleanup that runs on the way out, such as releasing a lock, now runs in those cases too. The exit code and the error message are unchanged. A suggestion attached to such an error prints on stderr as a warning.
- `doPushAll()` resolves with a `PushAllSummary`, the aggregate that `knarr push --all --json` prints, instead of `void`. API callers get each package's `PushSummary` without parsing stdout. When a package fails it throws a `PushAllError` whose `summary` holds the same aggregate, so the failure case keeps the detail too. `PushAllSummary` and `PushAllError` are exported from `knarr`.
- `PublishOptions.preflight` and `PushOptions.preflight` take `"report"` or `"enforce"`. Omitted, no checks run, so existing callers are unaffected. `"enforce"` throws the new `PreflightError`.
- `PreflightIssue.code` is now the `PreflightCode` union instead of `string`. New exports: `PREFLIGHT_CODES`, `PreflightError`, `PreflightCode`, `PreflightMode`.
- `knarr migrate` publishes and links the `--from` source before it removes `.yalc/`, `yalc.lock` and the `file:.yalc/` dependencies, and it takes `--no-check`. A refused publish used to land after the cleanup, which left the project on neither yalc nor Knarr with nothing to retry from, and the command had no way to skip the checks. For a package that `package.json` no longer declares afterwards, migrate drops the backup it took of the yalc copy, which pointed into the `.yalc/` it deletes, and says that the next install can prune the link. A registry install that is still declared keeps its backup, so `knarr remove` restores it.
- `~/.knarr/consumers.json` now carries a format version: `{ "version": "1", "consumers": { "<package>": ["<project>"] } }`. The registry used to be a bare map of package name to project paths, which left no room to mark a later format change. Knarr still reads the old flat form and rewrites it in the new form on the next registry write, so no action is needed. A registry whose `version` is not `"1"` was written by a newer Knarr: `add`, `remove` and `clean` refuse to touch it and `doctor` fails its "Global registry" check, rather than treating it as empty. Knarr 1.0.0-canary.6 and earlier cannot read a registry this version has written. Downgrading means deleting `~/.knarr/consumers.json` and re-running `knarr add` in each consumer project.

### Fixes

- `knarr add` and `knarr use` stop before touching the project when they cannot read every link in `.knarr/state.json`. They treated such a file as no links at all, so they overwrote or deleted `.knarr/backups/<package>`, edited your Vite, Next.js or Tailwind config, and injected the package, and only then refused to record the link. The project was left injected, re-configured, and without the backup of whatever your package manager had installed. A missing `state.json` is still fine and still auto-initializes.
- `knarr push`, `knarr push --all` and `knarr dev` report a consumer whose `.knarr/state.json` they cannot read as failed, and `knarr push` exits 1. Such a consumer counted as "not linked in consumer state" and was skipped with a zero exit code, so a push looked clean while one project never received the build; with an entry Knarr cannot resolve, the push injected the new files and then failed to record them, leaving `node_modules` ahead of `state.json`. Nothing is injected now until the file reads cleanly, and the other consumers are pushed as before. Such a consumer fails its package's whole push, so `push --all` skips that package's workspace dependents and `dev --all` does not rebuild them until the file is fixed.
- `--no-check` does something. Pre-flight checks ran and printed, then published regardless, so the flag only changed the output.
- Pre-flight checks resolve a path the way the runtime does, so a correct package is not blocked. An `exports` target with a `*` is checked as far as the directory in front of it, a target ending in `/` as a directory, and a fallback array by its first valid entry, the one Node uses, since Node fails on a missing file rather than trying the next entry. `main` and `module` also resolve with a `.js`, `.json` or `.node` extension or through a directory's `index`, and `types` and `typings` with `.d.ts`, so `main: "lib/index"`, `module: "lib"` and `typings: "types/index"` pass. Each of those was reported as missing.
- A missing `bin` target reports `BIN_PATH_MISSING`. The code was documented but never emitted, because every path check reported `MISSING_PATH`. `PREFLIGHT_CODES` now lists every code the checks emit, and a test holds it to the set documented in `docs/commands.md`.
- Pre-flight checks resolve paths against the tree that will be published. `publishConfig.main`, `publishConfig.exports` and the other path overrides win over the top-level fields, and a `publishConfig.directory` is checked from that directory. Such a package was reported as broken when it was not.
- `knarr push --watch` and `knarr dev` print pre-flight errors and push anyway, so a save that leaves an entry point missing mid-build does not stop the watcher.
- `knarr status`, `knarr list`, `knarr list --history`, `knarr update`, `knarr restore`, `knarr remove` and `knarr remove --all` exit 1 when they cannot read every link in `.knarr/state.json`. They printed a warning, then an empty list or zero counts, and exited 0, so a script read a successful run off a project whose links Knarr could not see. The error now says which of the four cases it is, and a file a newer Knarr wrote asks you to upgrade Knarr instead of telling you to delete it. Under `--json` the commands still print their one document, with every count at `0`, and the exit code is what reports the failure. `doctor` and `explain` still diagnose such a file, `clean` still keeps the store entries of a project it cannot read, and `reset` is unchanged.
- A `.knarr/state.json` holding an entry whose package name and version Knarr cannot resolve now stops those commands too, instead of reporting the links that remain and exiting 0. 1.0.0-canary.4 made them work on the remaining links, but Knarr already refuses to write such a file, so `add`, `use` and `push` stopped while `list` and `restore` reported a project that looked healthy and was short a link. The warning still names every entry to remove.
- The programmatic `readConsumerState()` returns `reason` alongside `reliable: false`, one of `"corrupt"`, `"newer-version"`, `"dropped-links"` or `"unreadable"`.
- `knarr add --from <path> --json` and `knarr use <path> --json` run the source package's detected build, as a run without a terminal does. They used to skip the build under `--json`, so a script linked stale output while the same command without `--json` built first.
- `knarr doctor --fix` only sets up a directory that has a `package.json`. It treated any directory as a project it could repair, so running it from your home directory wrote `.knarr/state.json`, a `.gitignore` entry and `.knarr/restore.cjs` there. The setup checks now report that there is no `package.json` and change nothing.
- `knarr doctor` reports a `package.json` it cannot parse as a failing, unfixable `Postinstall restore` check and leaves the project alone. It read such a file as having no `postinstall`, offered to add the restore hook, wrote `.knarr/state.json`, the `.gitignore` entry and `.knarr/restore.cjs`, and then crashed on the unparseable JSON, so `--json` printed no document at all and the project was left half set up.
- A `--fix` repair that throws is recorded on its own check, as a FAIL with `fixable` false and the error as `unfixableReason`, instead of ending the command, so `doctor --fix` still exits 1. `doctor --json` always prints its one document now, whatever a single repair hits.
- Every non-passing check in `knarr doctor --json` carries an `unfixableReason` exactly when `fixable` is false, which is what the key has always been documented to mean. A missing store entry, a package missing from `node_modules`, an unsupported Node.js version and several others reported `fixable: false` with a `null` reason, a Vite config Knarr could not read did the same, and a Vite or Next.js rewrite that failed left `fixable: true` beside a reason. A failed rewrite now sets `fixable` false.
- `docs/commands.md` lists the checks `doctor` actually runs, and says that each result's `name` and `message` are human-readable text rather than stable identifiers. The table named checks that do not exist and left out `Stale registry entries`, `Vite integration`, `Next.js integration`, `Yarn linker` and `Node.js version`.
- `docs/bundlers.md` documents `KnarrWebpackPluginOptions.root`, and `docs/api.md` documents both bundler plugins' options. The webpack plugin accepted `root` with no mention of it anywhere.
- The Vite and Webpack/rspack plugins no longer read an untrusted `.knarr/state.json` as "nothing is linked". A corrupt file, an unreadable one, or one written by a newer Knarr now warns once through the bundler's own logger, names the file and `knarr doctor`, and keeps the linked packages from the last good read, so the dev server keeps reloading on push. Both plugins validate the file with the same parser the CLI uses. A missing `.knarr/state.json` still means nothing is linked.
- The Webpack/rspack plugin rebuilds a package linked after the dev server started. Its `snapshot.managedPaths` exclusion was built once at startup, so webpack cached such a package as an immutable `node_modules` dependency; and once the exclusion did cover it, the cache entry webpack had keyed by the package's version stayed valid, so an edit that left the version alone was never rebuilt and the dev server went on serving the first build. The plugin now also forces a rebuild of the files webpack cached before the link. With rspack the exclusion still covers only the packages linked at startup, because rspack compiles `snapshot.managedPaths` natively before the first build and its `NormalModule` has no `needBuild` hook.
- The Vite and Webpack/rspack plugins notice the first `knarr add` made while the dev server runs. Creating `.knarr/state.json` makes the watcher report an `add` rather than a `change`, and only a `change` re-read the file, so that first package stayed pre-bundled (Vite) or cached (webpack) until the dev server was restarted. The WebContainer polling fallback had the same gap, because it ignored the file's first appearance.
- The Vite plugin keeps polling and reloading across a `server.restart()`. Vite configures the new server before it closes the old one, and both shared the plugin's timers, so closing the old server cancelled the new one's pending reload and its WebContainer `state.json` poll, which never came back. Each dev server now owns its timers.
- The Vite plugin clears its pending reload and restart timers when the dev server closes in middleware mode. It only cleaned up on an HTTP server close, so an embedded Vite server (SSR frameworks, tests) left timers behind that could reload or restart a server that was already gone.
- The Vite and Webpack/rspack plugins name a link in `.knarr/state.json` whose package name or version Knarr cannot use, as the CLI does. They skipped it without a word and watched the rest.
- A suggestion that follows an error now prints on stderr with the error, so `--json` no longer drops it. It printed on stdout at a level `--json` silences, so a script got the error without the step that fixes it. `knarr add` of a package missing from the store also prints its suggestion once instead of twice.
- `knarr dev --all --json` and `knarr push --all --watch --json` in a workspace with no publishable package print nothing on stdout. They printed the `push --all` aggregate, a line without the `event` key every NDJSON line is documented to carry.

## 1.0.0-canary.6

Seventh 1.0 release candidate, published under the `canary` dist-tag. In an npm or Yarn workspace, publishing now leaves out the files the workspace root ignores, as `npm pack` does.

### Fixes

- In an npm or Yarn workspace, `knarr publish` applies the workspace root's `.gitignore` or `.npmignore`, and those of the directories between the root and the package, as `npm pack` does. Knarr read ignore files only from the package directory down, so a file the root ignores, such as `secret.env`, was copied into the store and on to every consumer. A package the root's `workspaces` field doesn't list, every pnpm workspace, and every `publishConfig.directory` build keep their own rules only, as before (#100).

## 1.0.0-canary.5

Sixth 1.0 release candidate, published under the `canary` dist-tag. On Linux and macOS, stopping watch mode or timing out a lifecycle hook now stops everything the build or hook started, as it already did on Windows.

### Fixes

- On Linux and macOS, stopping watch mode stops the build it started, and a lifecycle hook that times out is stopped along with everything it started. Only the `/bin/sh` shell was terminated, and dash, Ubuntu's `/bin/sh`, forks even a simple command such as `node build.cjs`, so the build kept writing into your package after Knarr had gone. Knarr now reads the process table with `ps` and terminates the shell and every process below it, as `taskkill /t` already does on Windows. Without `ps`, as in some slim container images, only the shell is stopped (#104).

## 1.0.0-canary.4

Fifth 1.0 release candidate, published under the `canary` dist-tag. Watch mode survives a failed first push and watches glob `files` entries again, concurrent publishes of one package run one after another with their hooks, a mistyped flag exits 1 instead of being ignored, `--json` keeps stdout machine-readable on usage errors, the Vite, Next.js and Tailwind config rewriters leave code they cannot be sure of alone, `knarr remove` only takes back the config entries `knarr add` wrote, and Windows stops a timed-out hook or a closed watcher's build along with everything it started.

### Fixes

- Watch mode survives a failed first push. `knarr dev`, `knarr dev --all` and `knarr push --all --watch` exited 1 before watching anything when the initial publish or push failed, so a broken `prepack` or one unreachable consumer ended the session instead of starting it. They now report the failure, start watching, and retry on the next save. `knarr push` without `--watch` still exits 1, and a dependency cycle still exits 1 in every mode (#85).
- A `files` entry with a glob, such as `"dist/**/*.js"`, is watched again. Without a build command Knarr watches the directories in `package.json#files`, and chokidar 6 has no glob support, so such an entry matched nothing and only the initial push ever ran. Knarr now watches the directory above the first glob segment, `dist` here, and the package directory for a root-level glob such as `"*.js"` (#85).
- On Windows, stopping watch mode stops the build it started. The build ran under `cmd.exe`, and closing the watcher terminated only that shell, leaving the build writing into your package seconds after Knarr had gone. The whole process tree is now terminated. Linux and macOS still stop only the shell (#104).
- Two publishes of the same package directory at once, such as a watch-mode rebuild and a manual `knarr push`, now run one after the other. Only the store swap was locked, so their `preknarr`, `prepack`, `postpack` and `postknarr` hooks interleaved: a `prepack` that edits `package.json` and a `postpack` that restores it could fail with EBUSY or ENOENT and leave `package.json` without its `scripts`. The second publish now waits until the first has run its last hook (#91).
- A publish that has to wait for another one now waits up to four hook timeouts plus a minute, 3 minutes by default, instead of failing after about 2.5 seconds. A Knarr process holding a lock keeps it fresh, so a lock left behind by a crashed process is still taken over after its stale timeout (#88).
- `pnpm-workspace.yaml` with a flow-style list, `packages: ['packages/*']`, finds its packages. The parser only read block-style `- packages/*` entries, so `--all` and workspace version rewriting saw an empty workspace (#85).
- On Windows, commands no longer exit 1 because another program had a file open or had marked one read-only (#82).
  - Writing `.knarr/state.json` now retries for about a second while a reader holds it open. Windows refuses to replace an open file, so a Vite or Webpack dev server watching that file was enough to make `knarr add`, `knarr push` and `knarr remove` exit 1 after they had already injected the package, leaving the link untracked.
  - Injecting now clears the read-only attribute on a file it is replacing. One read-only file in a library's build output used to fail every push after the first and leave the consumer on the old build, and because Windows copies the attribute along with the file, the first push was what put it there.
- A mistyped flag no longer runs the command as if you had not typed it. `knarr publish --dryrun` published for real, because citty's parser drops flags it does not know. Knarr now checks every flag against the command's own flags plus the global ones before the command starts, exits 1, and names the closest flag it knows. A script that passed a flag Knarr used to ignore now fails loudly, which is the point. `--no-<flag>` negation, short aliases, `--flag=value`, and everything after `--` keep working, and `--verbose`, `--dry-run`, `--json`, `--version` and `--help` are accepted on every command (#84).
- `--verbose`, `--dry-run` and `--json` now take effect in every spelling Knarr accepts. They were matched against the raw arguments by exact text, so `knarr publish --dryRun` and `knarr list --json=true` passed validation and were then ignored, and `knarr publish --dry-run` really published in the first case. `--no-dry-run` and `--dry-run=false` turn the flag off (#84).
- A usage error under `--json` keeps stdout machine-readable. The banner and citty's usage text went to stdout, so an unknown flag, an unknown command or a bare `knarr --json` broke whatever was parsing the pipe, and `knarr --version --json` printed the whole help text. Usage errors now report on stderr only, `--version --json` prints `{ version }`, and `--help --json` prints `{ usage }` (#84).
- `knarr init --role librry` exits 1 instead of silently setting up the project as a consumer. `--role` now accepts only `consumer` and `library` (#84).
- An unusable package name in `.knarr/state.json` no longer takes `status`, `list`, `doctor`, `explain` and `restore` down with it. A link named `__proto__`, `React` or `../escape`, or one whose version is not a version, threw out of Knarr's path validation with a stack trace. Those links are now dropped when the file is read, with a warning naming each one, and the commands that only read the file work on the links that remain. Knarr treats the file as corrupt for writing, so `knarr add` and `knarr reset` stop and ask you to remove those entries rather than rewriting the file without them, which would have erased the links and let `knarr reset` delete a backup it could no longer see (#84).
- A command given an unusable package name, such as `knarr explain React`, reports the problem instead of dumping the exception. Every command's unexpected errors now print one message, with the matching suggestion where there is one, and the stack only under `--verbose` (#84).
- On Windows, linking from a path that differs only in case no longer registers the project twice in `~/.knarr/consumers.json`, which made `knarr push` copy into the same consumer twice and left a stale registration behind on `knarr remove`. Consumer paths are compared the way the filesystem compares them, so `knarr explain` no longer reports a project reached through another spelling of its path as unregistered, and `knarr clean` recognises such a project as one whose store entries it must preserve (#84).
- `knarr update --dry-run` says what it would do. It reported packages as updated and printed no preview, although it wrote nothing (#84).
- The Vite, Next.js and Tailwind config rewriters now read your config with one shared scanner that knows comments, strings, template literals and regex literals, so they edit the config you wrote and leave everything else alone. Where they cannot be sure, they change nothing and print the edit for you to make by hand (#86).
  - Vite: `knarr()` goes into the top-level `plugins` array of the exported config object, not into the first `plugins` key in the file, which could be `css.postcss.plugins`. An apostrophe in a line comment, such as `// don't drop this`, used to move the `import` into the middle of the config object and leave a file that no longer parses. A regex literal holding a quote, such as `/'/g`, used to hide the real `plugins` array and add a second one. A `plugins` key that is not an array literal is now left alone with a message instead of getting a duplicate key.
  - Next.js: entries you wrote in `transpilePackages` survive. Spreads and identifiers, as in `[...shared.transpile, UI, 'local-ui']`, were dropped on both add and remove. A commented-out `// transpilePackages: [...]` was edited while the real config got nothing. The stock `next.config.ts` with `const nextConfig: NextConfig = {}` is now recognized, and a `transpilePackages` that is not an array literal is left alone.
  - Vite and Next.js: a config object with a shorthand key, as in `defineConfig({ plugins })`, or a spread, as in `{ ...shared }`, is left alone with a message. The rewriter used to add a second `plugins` or `transpilePackages` key that the user's own value overrode, and report success.
  - Tailwind: `@source` goes after the last top-level `@import`, `@source` or `@plugin`, never inside an `@theme { }` block. A package whose name prefixes one already registered, such as `@acme/ui` next to `@acme/ui-kit`, is no longer treated as already present, and a commented-out `@source` no longer counts as one.
- `knarr remove` takes back only the `transpilePackages` and `@source` entries that `knarr add` wrote. It used to delete any entry for the package, including one you had written yourself before linking it. Each link records what it added in `.knarr/state.json` under `configEdits`. A link made by 1.0.0-canary.3 or earlier has no such record, so `remove` leaves both entries in place and says so (#86).
- `KNARR_HOOK_TIMEOUT` is validated. A value that is not a whole number of milliseconds, such as `abc`, made every hook time out at once with "timed out after NaNs". Knarr now stops before publishing and names the variable and the accepted range, 1 to 2147483647 (#88).
- On Windows, a lifecycle hook that times out is stopped along with everything it started. Only its `cmd.exe` shell was terminated, so the script kept running after the publish had failed. Linux and macOS still stop only the shell (#104).
- `catalog:` versions resolve when `pnpm-workspace.yaml` indents the named catalogs under `catalogs:` by any amount, such as four spaces. Only two-space indentation was read, so the store copy kept the unresolved `catalog:` specifier (#88).
- pnpm with `nodeLinker: hoisted` no longer warns that a declared package is not installed in the pnpm virtual store. Knarr reads the linker from `node_modules/.modules.yaml` and treats the install as a plain `node_modules` layout (#88).
- `knarr add`, `knarr use` and `knarr publish` print an expected refusal, such as a corrupt `.knarr/state.json` or a Windows `EPERM`, as a message and a suggestion instead of a stack trace. `--verbose` still shows the stack (#88).

## 1.0.0-canary.3

Fourth 1.0 release candidate, published under the `canary` dist-tag. Knarr now publishes exactly the files `npm pack` would, `knarr remove` restores the package your package manager last installed, injecting keeps a package's nested `node_modules/`, linking never replaces another package's bin command, history holds only real builds, and the Webpack plugin works on webpack 5.105.

### Fixes

- Backups of the originally installed package now track what is installed, so `knarr remove` restores the copy your package manager last put there and never a Knarr build (#81).
  - `knarr add`, `knarr use`, `knarr push`, `knarr update` and `knarr restore` write a `.knarr-injected` marker file into the package directory before copying anything into it. Its presence is how Knarr tells its own copy apart from one your package manager installed, including a copy only half written by an interrupted run. You will see the file in `node_modules/<package>/`. Leave it there; `knarr remove` takes it away with the rest of the injected copy, and it never ends up in a backup.
  - `knarr remove` now checks what is installed. When your package manager reinstalled the package since you linked it, for instance through `npm install my-lib@1.2.3`, which skips the root `postinstall` hook, the marker is gone with the directory Knarr wrote, so `remove` keeps that install and drops the older backup instead of restoring over it. This now also holds when the registry ships exactly the bytes you published.
  - `knarr restore`, `knarr push`, `knarr update` and re-linking an already-linked package all back up such a reinstall before they overwrite it. `knarr restore` used to back up the Knarr copy itself whenever your store had moved on, which a `knarr publish` without a push is enough to cause, and the other three never refreshed the backup at all.
  - A link retried after a failed one keeps the first backup, an orphan backup left behind by an abandoned link is replaced by what is installed now, and an orphan backup with nothing installed is dropped rather than restored over your empty `node_modules`.
  - Replacing a backup now moves the old one aside, puts the new one in place, and only then deletes it. A run interrupted in between leaves the package in `.knarr/backups/.previous-<name>`, and the next `knarr restore` or `knarr remove` puts it back or drops it, whichever the interrupted run had got to. A failed replacement used to leave the link claiming a backup that was gone, so the next `knarr remove` deleted the package. It also no longer leaves an empty `.knarr/backup-staging/` directory behind.
  - `knarr remove` deletes the backup only after the link is gone, so retrying a remove that failed partway restores the original again instead of deleting it. When restoring the backup fails, for example on a file Windows has locked, `remove` now reports the package as failed and keeps both the link and the backup. It used to warn, unlink the package and leave the backup orphaned.
  - `knarr reset` refuses to run when `.knarr/state.json` is unreadable, and keeps `.knarr/` and its backups when a package can't be removed. Both cases exit 1. It used to delete every backup and exit 0.
  - Links recorded by an earlier 1.0.0 canary have no marker to go by. Knarr treats their installed copy as its own, so it never backs that copy up over your original, and `knarr remove` restores their backup as those versions did. The first `knarr push`, `knarr update` or `knarr restore` writes the marker and records it in `.knarr/state.json`, after which the link behaves like a new one.
- Injecting keeps a `node_modules/` directory inside the package it injects into, at any depth. Your package manager puts one there when a dependency version conflicts with the hoisted one, and Knarr deleted it as a stale file, so the consumer resolved the hoisted version instead. A published package never ships `node_modules`, so Knarr now leaves every such directory under the package alone (#79).
- A build history no longer lists the staging directory of an interrupted publish as a build. Capturing the replaced build stages it under `history/` before moving it into place, and a process killed in between left that directory behind, where `knarr list --history` and `knarr rollback` read it as a build whose files lived in the staging directory. Only a build id now names a history entry, so the leftover is invisible, and `knarr clean` removes it once no publish could still be using it (#69).
- Pushing with `--force` no longer spends a history slot on a build identical to the one it publishes. `--force` republishes and re-copies every file even when nothing changed, which is what it is for, but the build it replaced was then kept as a historical build, pushing a real earlier build out of the history and offering `knarr rollback` a target that changes nothing. Knarr now captures the replaced build only when its content differs (#70).
- `knarr list --history` reports when each build was replaced, which is the order the list is in and the time you pick a rollback target by. It showed when the build was published, so the ages could read out of order. The `--json` entries now carry `replacedAt` next to `publishedAt` (#71).
- `knarr publish` now puts exactly the files `npm pack` would publish into the store, so a linked package is the package your consumers would install from the registry. Knarr resolved the `files` field and `.npmignore` itself and got several cases wrong, and three of them copied files npm never publishes into every consumer's `node_modules` (#78).
  - An `.npmrc` inside a published directory, which can hold a registry token, was copied. Knarr applied neither npm's always-excluded names nor a nested `.npmignore` inside a directory named by `files`, so a `dist/.npmrc`, `dist/.npmignore` and files a `dist/.npmignore` excluded all went into the store and on to every consumer. Rotate any token that sat in a published directory.
  - A `files` entry that reached through a symlink or a Windows junction, such as `"outside/secret.txt"` where `outside` is a junction, copied a file from outside the package into the store. Nothing outside the package directory is published now.
  - A negated `files` entry such as `"!dist/*.map"` made Knarr publish the whole package, `src/` and `.env` included, because it matched no file as a literal path or a glob and the rest of the list was dropped. Negated entries now subtract from the set, as npm's do.
  - With a `files` field, Knarr dropped the `main`, `browser` and `bin` targets and the lowercase or suffixed readme and licence variants, so `readme.md`, `LICENSE.md` and the file your `bin` points at were missing from the store.
  - Without a `files` field, an anchored `.npmignore` pattern such as `/src` and a pattern such as `*.log` matching a nested file were both ignored, and `package-lock.json`, other lockfiles and `.npmignore` itself were published.
  - On Windows, a `files` entry whose case differed from the directory on disk, such as `"Dist"` for a `dist/` directory, published only `package.json`. Matching is case-insensitive now, as npm's is.
  - Knarr no longer drops `test/`, `tests/`, `coverage/`, `.github/`, `.vscode/`, `tsconfig.json` and the other names it used to exclude by itself. npm publishes them unless your `files` field or an ignore file says otherwise, so a linked package that used to be missing a directory now has it. Add it to `.npmignore` if you do not want it. Knarr still never publishes its own `.knarr/` directory. A `files` field that isn't an array of strings now fails that package's publish with a clear error, where it used to be ignored.
- `new KnarrWebpackPlugin()` no longer breaks webpack's snapshot cache. The `snapshot.managedPaths` pattern it added had no capture group, so webpack 5.105 threw `TypeError: Cannot read properties of undefined (reading 'length')`, and newer webpack warned `Managed item ... isn't a directory or doesn't contain a package.json` and cached the wrong directory as a package. The pattern now captures the `node_modules` directory webpack asks for, and it excludes a scoped linked package on Windows paths as well as POSIX ones. The Vite plugin now merges its `node_modules` rule into the watcher's ignore list instead of replacing it, so your own `server.watch.ignored` patterns and Vite's cache and output directories stay ignored. (#87)
- Linking a package whose `bin` name is already taken in `node_modules/.bin` leaves the existing command alone and warns, naming the bin. A library declaring `bin: { vite: ... }` used to replace the consumer's real `vite` command, and `knarr remove` then deleted it, so `vite` was gone from `node_modules/.bin` entirely. Knarr now writes and deletes only a `.bin` entry that points into the package it is linking (#80).

## 1.0.0-canary.2

Third 1.0 release candidate, published under the `canary` dist-tag. Injecting over an `npm link` no longer touches the linked library, failing commands now exit 1, and `postpack` hooks always run after `prepack`.

### Fixes

- Injecting over an `npm link` or `file:` link no longer writes into the linked library. Knarr followed `node_modules/<pkg>` to the library source, copied the store over it, and deleted every source file the package doesn't publish (`src/`, `.git/`). It now replaces the link itself with an injected copy and warns. It refuses when a parent such as `node_modules/@scope` is the link, and leaves bin links alone when `node_modules/.bin` links outside `node_modules`. (#76)
- These commands now exit 1 when they report a failure, after printing their output (or the `--json` document), so scripts and CI can detect it (#83). They exited 0 before:
  - `knarr publish -r` when a package fails to publish. Private packages without `--private` now count as `skipped`, not `failed`, including ones with no `version`. A private package with `publishConfig.directory` is still handed to the publisher, which checks the published manifest.
  - `knarr remove --all` when a package fails to be removed.
  - `knarr rollback` when there is no build history, the `--build-id` is not in history, or the restore fails.
  - `knarr restore` when a package fails to restore. The postinstall hook still lets the install succeed and now prints its "NOT restored" warning.
  - `knarr check` when an issue is an error (`passed: false`).
  - `knarr dev --all` and `knarr push --all --watch` on a dependency cycle, as `push --all` already did.
  - `knarr update` when a package is missing from the store or fails to update.
- `knarr publish` runs `postpack` and `postknarr` when the content is unchanged and when the publish fails after `prepack`, for example on a private package without `--private`. It skipped them after `preknarr` and `prepack` had already run, so a prepack/postpack pair that edits `package.json` (clean-package, for example) left the source manifest stripped. (#77)

## 1.0.0-canary.1

Second 1.0 release candidate, published under the `canary` dist-tag. `knarr push` now exits 1 when a consumer fails to update.

### Fixes

- `knarr push` exits 1 when a consumer fails to update, after printing the summary (or the `--json` document). It exited 0, unlike `push --all` and `rollback`, so scripts saw a failed push as a success.

## 1.0.0-canary.0

First 1.0 release candidate, published under the `canary` dist-tag. It fixes the `--json` output shapes, history and rollback ordering, and `--no-X` flags, stops exporting CLI plumbing from the `knarr` API, and defines what 1.x keeps stable.

### Breaking

These change `--json` output, so scripts that parse it need updating. Each command now prints one shape with every key present, including when there is nothing to do. `docs/commands.md` lists each shape.

- `knarr remove --json` prints `{ removed, failed, elapsed }` on every path, with `removed` and `failed` as arrays of package names. It used to print `{ removed: 1, package }` for one package, `{ removed, failed }` as counts for `--all`, and `{ removed: 0 }` when there was nothing to remove.
- `knarr list --history --json` prints `{ history: {} }` when nothing is linked, instead of `{ packages: [] }`.
- `knarr restore --json` always includes `failedPackages` and `elapsed`. `knarr update --json` always includes `missing`, `failed`, and `elapsed`. `knarr reset --json` always includes `removed` and `elapsed`.
- Push summaries (`push`, `dev`, `rollback`) always include `skippedReason`, and each `consumerResults` entry always includes `reason` and `error`, as `null` when they don't apply. `knarr doctor --json` always includes `unfixableReason` on each check, `null` when the check can be repaired. API: `doPush()` returns these as `null` instead of leaving them out.
- `knarr push --all --json` prints one aggregate document, `{ packages, pushed, failed, skipped, elapsed, summaries }`, instead of one pretty summary per package. The per-package summaries are in `summaries`.
- `knarr push --watch --json` and `knarr dev --json` print each push summary as one compact line, so their stdout is NDJSON. It used to be a stream of pretty-printed documents, which no JSON parser accepts as a whole. With `--all`, each package's push is its own line, and no aggregate document is printed, so every line is a push summary.
- Removed internal helpers from the `knarr` API before 1.0: `ringBell`, `Timer`, `isNodeError`, `normalizePath`, `recordMutation`, `printDryRunReport`, `resetMutations`, `isComplexConfig`, `killActiveBuild`, `WatchOrchestrator`, and the types `MutationType` and `DryRunMutation`. They were plumbing for the CLI, not part of Knarr's job, so 1.0 doesn't freeze them. Use `knarr dev --all` for cascading workspace watch.
- `doPush()` is documented as resolving with a `PushSummary`, and `PushSummary`, `PushConsumerResult` and `PushAllOptions` are now exported, so code can name the types that `doPush()` and `doPushAll()` already use.

### Documentation

- The [stability policy](docs/adr/0005-stability-policy-for-1-0.md) defines what 1.x keeps stable: commands, flags, exit codes, `--json` shapes, the `knarr`, `knarr/vite` and `knarr/webpack` exports, `package.json#knarr` fields, environment variables, and on-disk state. From 1.0 on, breaking changes need a major release.
- `docs/commands.md` documents every `package.json#knarr` field and `KNARR_VERBOSE`.

### Fixes

- `knarr --version` prints only the version. It printed the ASCII banner first, so `$(knarr --version)` captured the banner too.
- `--json` stdout now carries nothing but the JSON document. Lifecycle hooks, build commands and package-manager installs write their stdout to stderr while `--json` is active, so a `preknarr: "echo HOOK"` hook no longer puts `HOOK` in front of the document.
- Warnings and error messages reach stderr under `--json`. They were silenced along with the progress output, so a failing command such as `knarr remove missing-pkg --json` exited 1 saying nothing at all, and `knarr push --all --json` never said which package failed.
- Declining a confirmation prints the command's documented empty shape instead of nothing. Affects `knarr remove --all`, `knarr reset` and `knarr clean`.
- `knarr remove <package> --json` reports a failed removal as `{ removed: [], failed: [<package>] }` and exits 1. It used to print no document at all, unlike `--all`.
- `knarr update <package> --json` exits 1 with every count at 0 when the package is not linked. It exited 0 with that payload when nothing was linked and 1 with no payload otherwise.
- `knarr push --json` prints the summary when the store entry is missing after a publish, instead of reporting the failure only on stderr.
- `--no-scripts` (`publish`, `push`, `dev`), `--no-check` (`publish`), and `--no-cascade` (`push`, `dev`) now take effect. citty parses `--no-X` as `X=false`, so the flags declared as `no-X` were always off: hooks and pre-flight checks still ran and cascading rebuilds stayed on.
- `knarr doctor --fix` no longer crashes with `EEXIST` when `.knarr` is a file. It reports the postinstall restore fix as not auto-fixable and says to move the file and run `knarr init`. A `.knarr` link to a deleted directory gets the same report instead of an `ENOENT` crash.
- `knarr add <pkg> --from <path> --dry-run` (and `knarr use --dry-run`) previews the link for a package that was never published, instead of exiting 1 with "not found in store". It still fails, like the real run, when the source is a different package or version than the one asked for.
- Rollback history keeps up to `historyLimit` builds (default 3). Each publish used to drop every older history entry, so `knarr rollback` could only go back one build.
- `knarr publish`, `push --all`, and `dev --all` honor each package's own `package.json#knarr.historyLimit`. `publish` ignored it, and the `--all` modes used the workspace root's value for every package.
- `knarr rollback` with no `--build-id` restores the build that was live just before the current one. History is now ordered by when each build was replaced (a new `replacedAt` field on `HistoryEntry`), not when it was first published, so a republished or rolled-back build is no longer skipped.
- `knarr add <pkg> --from <path>` links the version it just published. When the store held a newer-published version of the same package, it linked that one instead, and `--dry-run` previewed it.
- `package.json#knarr.notify` takes effect in `push --watch` and `dev`. The `--notify` flag defaulted to off, which always overrode the config value.
- `knarr doctor` exits 1 when a check fails and `--fix` did not fix it, so scripts and CI can rely on its exit code.
- `knarr remove` checks whether a bin shim belongs to the package through a single file handle, so the file can't be swapped between the check and the read.
- Vite config edits keep the config valid when a plugin entry has a trailing `// comment` (the added comma used to land inside the comment), when a plugin's options hold a string with `)` or `,`, when removing `knarr()` from after an entry with a comment or from below its own comment, and when a commented-out `plugins: [...]` line sits above the real one.

## 0.3.2

Patch release. Fixes a blank page in Vite apps whose linked package pulls in CommonJS dependencies, a wrong "isn't in package.json" hint for consumers without a `version`, and blank lines in rewritten Vite and Next.js configs.

### Fixes

- Vite plugin: a linked package's CommonJS dependencies no longer reach the browser unconverted (a blank page). The plugin adds the package's JavaScript `dependencies` to `optimizeDeps.include` as `linked-pkg > dep`, skipping CSS-only and types-only packages.
- `knarr add`/`use` no longer says a package isn't in `package.json` when the consumer's `package.json` has no `version` field. The same bug made pnpm and Yarn pnpm-linker consumers without a `version` skip the virtual-store lookup.
- Vite and Next.js config edits no longer add blank lines between plugin entries when the config contains a blank line.

## 0.3.1

Patch release. Knarr now installs as a single package with no runtime dependencies, about a quarter of its previous install size.

### Changes

- **Zero runtime dependencies.** Installing Knarr now installs one package instead of six: chokidar, citty, and picomatch are bundled into every entry, and xxhash-wasm is gone. The CLI, API, and plugins share one set of chunks instead of shipping the core twice, so the unpacked package drops from about 500 KB to about 290 KB (about 1.1 MB to 290 KB with dependencies). Public exports and CLI behavior are unchanged.
- Incremental copy compares same-size files byte by byte instead of hashing both with xxHash64. Hashing both files read the same bytes, so this is as fast, and the answer is exact.

### Fixes

- Injection no longer fails with `EISDIR` when the consumer has a directory where the new build has an empty file. The directory is replaced.

## 0.3.0

Minor release (breaking for the programmatic API only). Fixes linked builds leaking into other projects through pnpm's hardlinks, changed files that never reached `node_modules`, and corrupt state files that wiped links or registrations.

### Breaking

- API: `ConsumerState.links` and `ConsumersRegistry` are `OwnRecord<…>` (branded null-prototype maps), so code that builds them from a `{}` literal no longer type-checks.
- API: `registerConsumer`, `unregisterConsumer`, and `cleanStaleConsumers` throw when `~/.knarr/consumers.json` is corrupt, instead of replacing it with an empty registry.

### Fixes

- **Injection no longer corrupts other projects through pnpm's hardlinks.** pnpm (and Bun) hardlink installed files to a global content-addressable store. Knarr overwrote those files in place, so a linked build also showed up in every other project using the same package version, and in the store itself, and `knarr remove` only restored the linked project. Knarr now writes each file to a temp file and renames it into place, which leaves the shared store files untouched. On Windows the rename retries for about a second while another process holds the file open. `pnpm store status` lists store packages that an earlier Knarr version modified.
- `list`, `clean`, `doctor`, `add`/`use`, and `update` no longer fail with `Invalid package version` while a publish holds its lock, and never pick up a publish's temp directory as a store entry. `clean` removes only the temp directories a publish creates (`<entry>.tmp-<pid>-<ms>` and `<entry>.old-<ms>`), takes their age from the timestamp in the name rather than the directory's modification time, and leaves those younger than 5 minutes alone, so it can't delete the files of a publish that is still running.
- A corrupt `~/.knarr/consumers.json` is no longer replaced with an empty registry, which dropped every registration and let `clean` delete store entries that linked projects still used. `add`/`use` and `remove` still link and unlink but leave the registry unchanged and warn how to recover, `clean` stops with that advice, and `doctor` fails its "Global registry" check. The exported `registerConsumer`, `unregisterConsumer`, and `cleanStaleConsumers` throw in that case instead of writing. Packages named like `Object.prototype` members (for example `constructor`) can be registered.
- A package named like an `Object.prototype` member (`constructor`, `toString`) no longer counts as linked in every project: `getLink()` and `knarr remove` saw a built-in function in `.knarr/state.json` where there was no link. The public `ConsumerState.links` and `ConsumersRegistry` types are now `OwnRecord<…>` (null-prototype maps), so a `{}` literal no longer type-checks as one.
- `dev`/`push --watch` with a build command no longer watches its own build output. A package that builds into `lib/` (listed in `files`, or as the directory of `main`, `module`, or `types`) kept rebuilding, because each build changed the files it watched. `src/` stays watched when `files` also publishes it as source. Set `package.json#knarr.watchPatterns` to override the watched paths.
- Injection compares the contents of same-size files instead of trusting a matching modification time. The first copy in `node_modules` comes from the package manager, and two builds of the same size written within one timestamp tick looked identical, so the new build never replaced the old one.
- Two Knarr processes injecting into the same package at once (for example `knarr dev` and the restore hook during an install) no longer delete each other's in-flight temp files, which failed the other run with `ENOENT`. Temp files left by processes that have exited are still removed.
- `knarr init`, and the setup that `add`/`use` run on a project, no longer wipe the links in a corrupt `.knarr/state.json`. They read it leniently, got no links, and wrote that back. They now stop with the same recovery advice as `add` and `remove`, and every write to the file holds its lock.
- `dev`/`push --watch` also skips build output that only `exports` points into, as it already did for `main`, `module`, and `types`.
- Publishing always reads file contents. An in-memory cache keyed by mtime and size skipped rebuilt files that kept their size and timestamp (common with coarse timestamps or tools that preserve mtime), so the change never reached consumers. Dropping it also lowers memory use in long `dev --all` sessions, which kept every published file in memory.

### Improvements

- Terminal colors use Node's built-in `util.styleText` instead of `picocolors`, so the CLI bundles one fewer dependency. Colors now follow the output stream: piped output and CI logs are plain unless `FORCE_COLOR` is set, including on Windows, where `picocolors` always colored. `NO_COLOR` still turns them off.

### Maintenance

- Every build now runs `publint` and `@arethetypeswrong/core` (ESM-only profile) against the packed tarball, and fails on any finding, so broken `exports` paths or unresolvable types can't be released.

## 0.2.0

### Breaking

- Require Node.js 22.22 or newer (was 22.12), the minimum for chokidar 6. `knarr doctor` now checks the minor version too.

### Fixes

- **Installs no longer silently drop linked packages.** After `npx knarr use` (the Quick Start path), every `npm install` removed the link with no message. The old `postinstall` hook needed `knarr` on PATH, and its `|| exit 0` hid the failure. The new hook runs a local, gitignored `.knarr/restore.cjs` that records the Knarr CLI that made the links. It works without a global install, does nothing for teammates without Knarr, and warns when it can't restore. The next `knarr use`/`add`, `knarr init`, or `knarr doctor --fix` upgrades existing hooks.
- **Version bumps no longer break the dev loop.** After the library bumped its version, pushes to pnpm, Yarn pnpm-linker, and Bun consumers failed with "target contains version 1.0.0". The consumer's own `node_modules/<pkg>` link is now checked by package name. Scanned virtual-store entries still must match the version. `push` also records the new version, so `status` stays accurate.
- **No more silent no-ops without a terminal.** In CI, scripts, or agents, commands showed a prompt they couldn't read and exited 0 having done nothing. Prompts with a safe default now take it and say so. Destructive confirmations exit 1 and ask for `--yes`, and `init` names `--role`.
- Windows: build commands and lifecycle scripts with quoted paths (for example `node "C:\Program Files\tool\build.js"`) work. Package-manager installs run by Knarr quote their arguments and no longer print Node's `DEP0190` warning.
- Windows: `knarr use`/`add` no longer fail with `EPERM` without symlink privilege when the installed package is an npm `file:` junction. Backups now recreate directory links as junctions.
- `knarr init --role library` writes `knarr:publish`/`knarr:dev` scripts that work without a global install (`npx --yes knarr …`, or plain `knarr` when it is a dependency).
- `dev`/`push --watch`: a failed rebuild says consumers keep the last pushed build, instead of the misleading "No successful push yet".
- pnpm/Yarn pnpm-linker: no fallback warning when linking a package that isn't installed yet. A declared-but-missing package warns once (it printed twice) and names the install command.
- Auto-configuring an empty Vite `defineConfig({})` produces a properly formatted config.
- Webpack/rspack plugin: no `add()` on a closing watcher.

### Improvements

- Secure-coding enforcement: `pnpm lint` now runs strict TypeScript over source and tests plus oxlint security rules, type-aware ones included. The rules ban `JSON.parse` outside `src/utils/json.ts`, `child_process` outside `src/utils/shell.ts`, `eval`, unsafe `any`, floating promises, and non-null assertions. Fixes found along the way:
  - Ctrl+C no longer hangs `dev`/`push --watch` when a watcher fails to close.
  - A failed Vite dev-server restart is logged instead of becoming an unhandled rejection that kills the dev server.
  - `pnpm-workspace.yaml` catalogs named `__proto__`, `constructor`, or `toString` no longer resolve to injected or built-in values.
  - A malformed scoped package name (`"@scope"`) no longer creates a bin called `undefined`.
  - Manifests whose `name` or `version` aren't strings are rejected before they reach store paths.

- Upgrade the file watcher to chokidar 6. It confirms events against the filesystem, fixes false `change` events on Windows and ignored paths on WSL, and stops dropping updates while throttling.
- Clearer next steps:
  - "Next" hints use short relative paths and say `npx knarr` when `knarr` isn't on PATH.
  - `use` on a workspace package suggests `knarr dev --all` from the workspace root.
  - `knarr publish` says when linked projects still have the previous build.
  - `use`/`add` point out when the linked package isn't in `package.json`, because `npm install <pkg>` skips `postinstall` and prunes it.
  - A failed pre-publish build suggests installing the library's dependencies or using `--skip-build`.
- `dev --all`: log lines name their package, and cascades say which dependents rebuild and why.
- Quieter output: the Vite plugin's watcher setup details need `knarr({ verbose: true })` or `KNARR_VERBOSE=1`, and the detected build command is logged once. `--dry-run` reports show short paths; `--json` keeps absolute paths.
- Examples: packages list `types` first in `exports` (they pass `knarr check`), and apps use the new restore hook.

### Maintenance

- Security: every lockfile is on the latest patch releases, using the same 7-day release-age policy, and `pnpm audit`, `npm audit`, and `bun audit` are clean. Examples require `vite ^6.4.5`; the old `^6.0.0` floor allowed versions with six known advisories (GHSA-587h-7wmj-h5pm is high severity). CI uses `actions/setup-node@v7`, and the publish job no longer restores a shared dependency cache, which removes a cache-poisoning risk for releases.
- Security hardening:
  - Every GitHub Action is pinned to a commit SHA. Workflows default to `permissions: {}` and drop checkout credentials, and zizmor (pedantic) lints them.
  - The publish workflow is split: a read-only job builds, tests, and packs; an isolated OIDC job publishes the hash-verified tarball with provenance and blocked network egress.
  - New checks: dependency review on PRs (any severity, license allowlist), an all-severity audit of every lockfile, a tarball file allowlist, and OpenSSF Scorecard.
  - pnpm settings: `minimumReleaseAgeStrict`, `trustPolicy: no-downgrade`, no dependency install scripts, `blockExoticSubdeps`, `engineStrict`.
  - Dependabot also covers the example lockfiles. Added CODEOWNERS, a tighter `SECURITY.md`, and stricter Claude Code permissions.
- Toolchain: native and Rust-based. TypeScript 7 type-checks, tsdown (Rolldown) bundles with Oxc isolated declarations for the public `.d.ts`, and oxlint with tsgolint replaces ESLint and typescript-eslint. The public types and the bundled CLI are unchanged. Also pnpm 12, Vitest 5 (benchmarks ported to the test-context `bench` API), Vite 8.3, and Node 26 in the CI matrix. The example library fixtures use tsup 9 with TypeScript 6 (tsup's `.d.ts` build needs TypeScript's JS compiler API); the example apps use TypeScript 7. `pnpm audit` is clean.
- Agent setup for Claude Code (`CLAUDE.md` imports `AGENTS.md`, the single source of guidance; `.claude/agents`, `.claude/skills`, `.claude/settings.json`) and refreshed Codex agents.

## 0.1.3

- Centralize package-manager discovery, compatibility, installation layout, and command behavior behind npm, pnpm, Yarn, and Bun adapters.
- Keep tracked package-manager fallback, Yarn linker diagnostics, and virtual-store resolution consistent across add, init, doctor, update, restore, publish, inject, and push workflows.
- Expand adapter-level coverage for node_modules, pnpm, Yarn pnpm-linker, Yarn PnP, and Bun layouts.

## 0.1.2

- Fix watch mode on WSL Windows-mounted paths by enabling polling where native filesystem events are unreliable.

## 0.1.1

- Clarify README, FAQ, comparison, and yalc migration docs around native package-manager workflows, yalc, and Knarr tradeoffs.
- Recommend canary or prerelease packages for CI and release validation, with Knarr limited to local smoke tests.

## 0.1.0

- Expand package-manager support for Yarn Berry node-modules, Yarn pnpm-linker, Yarn PnP rejection, pnpm virtual stores, and Bun install layouts.
- Run Yarn PnP lifecycle hooks through Yarn and preserve package-manager layout metadata across restore, update, and push.
- Harden injection, doctor, and explain diagnostics against stale or external virtual-store targets.
- Improve publish output for `publishConfig.directory`, workspace aliases, catalog dependencies, `.gitignore` packing, and unchanged rewritten manifests.
- Make watch and dry-run workflows safer, including initial build handling, dry-run watch exits, dependency-aware workspace skips, and cascade failure handling.
- Add compatibility smoke coverage and package-manager-focused regression tests.

## 0.0.3

- Keep auto-installed setup dependencies from pruning freshly linked packages.
- Expose plugin entry points to CommonJS config files used by Webpack and rspack.

## 0.0.2

- Validate package names and versions before deriving store or consumer paths.
- Honor dry-run mode for setup, migration, copy, and install mutations.
- Preserve live store entries when publish or rollback swaps fail.
- Reuse resolved build commands for cascading workspace rebuilds.
- Fix generated Windows `.cmd` bin wrappers to invoke Node.

## 0.0.1

- Initial Knarr release.
