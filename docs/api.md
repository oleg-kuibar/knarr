# API Reference

Everything exported from `knarr` (the `src/index.ts` entry point). Install as a dependency to use programmatically:

```bash
pnpm add knarr
```

```typescript
import { publish, inject, getStoreEntry } from "knarr";
```

## Publishing

### `publish(packageDir, options?)`

Publish a package to the Knarr store.

```typescript
async function publish(
  packageDir: string,
  options?: PublishOptions
): Promise<PublishResult>
```

Reads `package.json`, resolves publishable files, computes a content hash, and copies to the store. Skips if the hash matches the existing store entry (unless `force` is set).

```typescript
const result = await publish("/path/to/my-lib");
if (!result.unchanged) {
  console.log(`Published ${result.name}@${result.version} [${result.buildId}]`);
}
```

### `PublishOptions`

```typescript
interface PublishOptions {
  allowPrivate?: boolean;   // allow packages with "private": true
  runScripts?: boolean;     // run prepack/postpack hooks (default: true)
  force?: boolean;          // bypass hash comparison
  historyLimit?: number;    // builds to keep in history (default: package.json#knarr.historyLimit, else 3; 0 disables)
  preflight?: PreflightMode; // run pre-flight checks before writing (default: no checks)
}
```

`preflight: "enforce"` runs the checks after the `prepack` hook and before anything is written, then throws a `PreflightError` when an issue has severity `"error"`, so the store keeps the previous build. `preflight: "report"` logs the same issues and publishes anyway, which is what the CLI's watch modes use. Omitting it runs no checks, so existing callers are unaffected.

### `PublishResult`

```typescript
interface PublishResult {
  name: string;
  version: string;
  fileCount: number;
  unchanged: boolean;       // true when the content hash matched the store, so nothing was written
  contentHash: string;      // "sha256v2:..." aggregate hash
  buildId: string;          // 8-char hex identifier
}
```

## Injection

### `inject(storeEntry, consumerPath, pm, options?)`

Copy a package from the store into a consumer's `node_modules/`.

```typescript
async function inject(
  storeEntry: StoreEntry,
  consumerPath: string,
  pm: PackageManager,
  options?: InjectOptions
): Promise<InjectResult>
```

Handles pnpm's `.pnpm/` virtual store by following symlinks. Performs incremental copy — only changed files are written.

Before copying anything, `inject` writes a `.knarr-injected` marker file into the target directory. It is how every later command tells its own copy apart from one your package manager installed, including a partly finished copy, so leave it in place. The incremental copy never deletes it, and it is not part of the published package: a reinstall replaces the whole directory and takes the marker with it.

```typescript
const entry = await getStoreEntry("my-lib", "1.0.0");
if (entry) {
  await inject(entry, "/path/to/my-app", "pnpm");
}
```

### `backupExisting(consumerPath, packageName, pm, version?)`

Back up the currently installed version before overwriting it, for a package that is not linked yet.

What is installed decides what happens. A directory carrying the `.knarr-injected` marker is Knarr's own, so it is never backed up and an existing backup is kept, which keeps the original through a link retried after a failed one. Anything else is what your package manager installed, and it replaces any existing backup, so an orphan backup from an abandoned link never outranks what is installed now. With nothing installed at all, a leftover backup is dropped rather than carried into the new link, because restoring it would put back a package your package manager never installed.

A directory that holds no files counts as nothing installed. A file in the package's place is an error, and so is never replaced.

Pass the `version` you will inject. With it, Knarr also finds a declared package whose `node_modules` link is missing in the pnpm or Yarn virtual store, as `inject` does. Without it, no virtual store is scanned.

A backup left aside by a replacement that was interrupted partway is moved back into place first, so a failed call never costs you the backup.

Putting the backup back is not part of this API. Run `knarr remove`, which restores it and then drops it.

```typescript
async function backupExisting(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string
): Promise<boolean>  // true if a backup exists afterwards
```

### `removeInjected(consumerPath, packageName, pm, version?)`

Remove an injected package from `node_modules/` and its bin links.

```typescript
async function removeInjected(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string     // linked version, to find a pnpm virtual-store target
): Promise<void>
```

### `InjectOptions`

```typescript
interface InjectOptions {
  force?: boolean;       // force copy all files, skipping the unchanged-file check
}
```

### `InjectResult`

```typescript
interface InjectResult {
  entry: StoreEntry;     // the build that was copied; newer than the one passed in when a publish replaced it meanwhile
  copied: number;        // files that were copied
  removed: number;       // files that were removed
  skipped: number;       // files that were unchanged
  binLinkCount: number;      // bin links created
  cacheInvalidationCount: number; // bundler caches cleared after the copy
}
```

### `checkMissingDeps(storeEntry, consumerPath, pm?)`

Check whether the consumer is missing any transitive dependencies.

```typescript
async function checkMissingDeps(
  storeEntry: StoreEntry,
  consumerPath: string,
  pm?: PackageManager
): Promise<string[]>  // array of missing package names
```

## Push

### `doPush(packageDir, options?)`

Publish a package to the store, then inject into all registered consumers. Used internally by both `push` and `dev` commands. It resolves with a `PushSummary`: `event` (always `"push"`, the discriminator for watch-mode NDJSON readers), the package `name`, `version` and `buildId`, whether the store was unchanged (`noChange`), consumer counts (`consumerCount`, `updatedConsumerCount`, `failedConsumerCount`, `skippedConsumerCount`), file counts, `elapsed` milliseconds, and one `PushConsumerResult` per consumer in `consumerResults`.

```typescript
async function doPush(
  packageDir: string,
  options?: PushOptions
): Promise<PushSummary>
```

```typescript
const summary = await doPush("/path/to/my-lib");
if (summary.failedConsumerCount > 0) process.exitCode = 1;
```

### `PushSummary`

```typescript
interface PushSummary {
  event: "push";
  name: string;
  version: string;
  buildId: string;
  noChange: boolean;              // the store already held this content
  skippedReason: string | null;
  consumerCount: number;
  updatedConsumerCount: number;
  failedConsumerCount: number;
  skippedConsumerCount: number;
  copied: number;                 // files, summed over consumers
  removed: number;
  skipped: number;
  binLinkCount: number;
  cacheInvalidationCount: number;
  elapsed: number;                // milliseconds
  consumerResults: PushConsumerResult[];
}
```

### `PushConsumerResult`

```typescript
interface PushConsumerResult {
  consumerPath: string;
  status: "updated" | "failed" | "skipped";
  copied: number;
  removed: number;
  skipped: number;
  binLinkCount: number;
  cacheInvalidationCount: number;
  reason: string | null;          // why a consumer was skipped
  error: string | null;           // why a consumer failed
}
```

### `PushOptions`

```typescript
interface PushOptions {
  runScripts?: boolean;   // run prepack/postpack hooks (default: true)
  force?: boolean;        // force copy all files, bypassing hash comparison
  historyLimit?: number;  // historical builds to keep per package
  emitOutput?: boolean;   // print the push summary under --json (default: true)
  preflight?: PreflightMode; // passed through to publish() (default: no checks)
}
```

`doPushAll` passes `emitOutput: false` to every package it pushes and prints one aggregate document instead. In the CLI's watch modes it lets each package print its own summary line and skips the aggregate, so every NDJSON line has the same shape. Set it yourself when your own code owns stdout.

## Store

### `getStoreEntry(name, version)`

Get a store entry by name and version. Returns `null` if not found.

```typescript
async function getStoreEntry(
  name: string,
  version: string
): Promise<StoreEntry | null>
```

```typescript
const entry = await getStoreEntry("my-lib", "1.0.0");
if (entry) {
  console.log(entry.meta.contentHash);
  console.log(entry.packageDir); // path to package/ dir in store
}
```

### `findStoreEntry(name)`

Find a store entry by name (any version). Returns the version that was last published or rolled back. Publishing an older version again counts, also when nothing in it changed.

```typescript
async function findStoreEntry(
  name: string
): Promise<StoreEntry | null>
```

### `listStoreEntries()`

List all entries in the store.

```typescript
async function listStoreEntries(): Promise<StoreEntry[]>
```

## Tracking

### `readConsumerState(consumerPath)`

Read the consumer state file (`.knarr/state.json`) and say whether it lists every link the project has. A valid file or a missing one gives `reliable: true` and the state. Anything else gives `reliable: false` with the `reason`, and the returned `state` then hides links: don't report success from it, and don't write it back.

There is no form of this read that drops the `reason`, because a dropped reason reads as "nothing linked".

| `reason` | Meaning |
| --- | --- |
| `"corrupt"` | Not valid JSON, or not a valid state file. |
| `"newer-version"` | `version` is not `"1"`, so a newer Knarr wrote the file. |
| `"dropped-links"` | Entries whose name and version Knarr cannot resolve were left out of `state.links`. |
| `"unreadable"` | The file exists but reading it failed, for example on permissions. |

```typescript
type UnreliableStateReason =
  | "corrupt"
  | "newer-version"
  | "dropped-links"
  | "unreadable";

type ConsumerStateRead =
  | { state: ConsumerState; reliable: true }
  | { state: ConsumerState; reliable: false; reason: UnreliableStateReason };

async function readConsumerState(
  consumerPath: string
): Promise<ConsumerStateRead>
```

To read one link, check `reliable` first, then index `state.links`:

```typescript
const read = await readConsumerState(consumerPath);
if (!read.reliable) throw new Error(`Cannot trust state.json: ${read.reason}`);
const link = read.state.links[packageName] ?? null;
```

### `addLink(consumerPath, packageName, entry)`

Add or update a link entry in the consumer state.

```typescript
async function addLink(
  consumerPath: string,
  packageName: string,
  entry: LinkEntry
): Promise<void>
```

### `removeLink(consumerPath, packageName)`

Remove a link entry from the consumer state.

```typescript
async function removeLink(
  consumerPath: string,
  packageName: string
): Promise<void>
```

### `getConsumers(packageName)`

Get all registered consumer paths for a package. Returns an empty array when the registry file is missing, corrupt, or was written by a newer Knarr.

```typescript
async function getConsumers(
  packageName: string
): Promise<string[]>
```

### `registerConsumer(packageName, consumerPath)`

Register a consumer in the global registry (`~/.knarr/consumers.json`). Throws without writing when the registry file is corrupt or was written by a newer Knarr.

```typescript
async function registerConsumer(
  packageName: string,
  consumerPath: string
): Promise<void>
```

### `unregisterConsumer(packageName, consumerPath)`

Remove a consumer from the global registry. Throws without writing when the registry file is corrupt or was written by a newer Knarr.

```typescript
async function unregisterConsumer(
  packageName: string,
  consumerPath: string
): Promise<void>
```

### `cleanStaleConsumers(options?)`

Remove registrations for consumer directories that no longer exist on disk. With `removeMissingLinks: true`, also remove registrations whose consumer state no longer links the package; consumers with unreadable state are kept and counted in `skippedUnreliableConsumerCount`. Throws without writing when the registry file is corrupt or was written by a newer Knarr.

```typescript
async function cleanStaleConsumers(options?: {
  removeMissingLinks?: boolean;
}): Promise<{
  removedConsumerCount: number;
  removedPackageCount: number;
  removedMissingLinkCount: number;
  skippedUnreliableConsumerCount: number;
}>
```

## Watching

### `startWatcher(watchDir, options, onChange)`

Start watching a directory for file changes and trigger a callback.

```typescript
async function startWatcher(
  watchDir: string,
  options: WatchOptions,
  onChange: () => Promise<void>
): Promise<{ close: () => Promise<void> }>
```

Uses chokidar. Implements debounce-effects strategy: changes are detected immediately but coalesced before triggering the callback. If new changes arrive during callback execution, re-triggers after it finishes.

### `runBuildCommand(buildCmd, cwd, label?)`

Run a build command through the platform shell and wait for it to finish. Quoted paths with spaces work on Windows. `label` prefixes the log line, for example with a package name.

```typescript
async function runBuildCommand(
  buildCmd: string,
  cwd: string,
  label?: string
): Promise<boolean>  // true if exit code 0
```

## Batch Push

### `doPushAll(startDir, options?)`

Push all workspace packages in topological (dependency-first) order. Discovers workspace packages, sorts by dependency graph, and pushes sequentially.

```typescript
async function doPushAll(
  startDir: string,
  options?: PushAllOptions
): Promise<PushAllSummary>

interface PushAllOptions extends PushOptions {
  skipPackages?: Iterable<string>;  // workspace package names to leave out
}

interface PushAllSummary {
  packageCount: number;        // publishable packages in the workspace
  pushed: number;              // packages that pushed to every consumer
  failedPackages: string[];
  skippedPackages: string[];   // left out by skipPackages or a failed dependency
  elapsed: number;             // milliseconds
  summaries: PushSummary[];    // one per package whose push completed, failed consumers included
}
```

It resolves with the same aggregate that `knarr push --all --json` prints. It throws a `CycleError` when workspace dependencies form a cycle, and a `PushAllError` ("Failed to push N workspace package(s)") after the run when any package failed to push. The error's `summary` holds the same aggregate, so a caller can see what pushed, what failed and why. Packages that pushed are left updated.

```typescript
const { pushed, skippedPackages } = await doPushAll("/path/to/monorepo");
```

### `PushAllError`

Thrown by `doPushAll()` after the run when any package failed to push. `summary` is the `PushAllSummary` the call would have resolved with.

```typescript
class PushAllError extends Error {
  readonly summary: PushAllSummary;
}
```

## Build History

### `listHistory(name, version)`

List all history entries for a package, sorted by `replacedAt` (newest first), so the first entry is the build that was live most recently.

```typescript
async function listHistory(
  name: string,
  version: string
): Promise<HistoryEntry[]>
```

### `getHistoryEntry(name, version, buildId)`

Get a specific history entry by buildId.

```typescript
async function getHistoryEntry(
  name: string,
  version: string,
  buildId: string
): Promise<HistoryEntry | null>
```

### `restoreHistoryEntry(name, version, buildId, historyLimit?)`

Restore a history entry as the current store entry. The returned entry's `packageDir` is where its files are now: the store entry, or still `history/` under dry run. Returns `null` when the build is not in history.

```typescript
async function restoreHistoryEntry(
  name: string,
  version: string,
  buildId: string,
  historyLimit?: number
): Promise<HistoryEntry | null>
```

### `resolveHistoryLimit(configValue?)`

Resolve the effective history limit from config or default (3). Throws unless it is a whole number of 0 or more.

```typescript
function resolveHistoryLimit(configValue?: number): number
```

## Pre-flight Checks

### `runPreflightChecks(packageDir)`

Run pre-flight validation checks on a package before publishing. Checks that entry points, exports, types, and bin paths are in the files the package publishes.

```typescript
async function runPreflightChecks(
  packageDir: string
): Promise<PreflightIssue[]>
```

A missing `main`, `module`, `types`, `typings`, `exports` or `bin` target is severity `"error"`. A missing `files` field and a misordered `types` condition are severity `"warn"`. `PREFLIGHT_CODES` lists every code the function can emit, and `docs/commands.md` documents the same set.

Paths are resolved against the tree that will be published: `publishConfig` path overrides win over the top-level fields, and a `publishConfig.directory` is checked from that directory, using its own `package.json` when it has one.

```typescript
const issues = await runPreflightChecks("/path/to/my-lib");
for (const issue of issues) {
  console.log(`[${issue.severity}] ${issue.code}: ${issue.message}`);
}
```

### `PREFLIGHT_CODES`

```typescript
const PREFLIGHT_CODES: readonly PreflightCode[]
```

### `PreflightError`

Thrown by `publish()` with `preflight: "enforce"` when a check fails. `issues` holds the blocking issues, and `message` lists them.

```typescript
class PreflightError extends Error {
  readonly issues: PreflightIssue[];
}
```

## Workspace

### `buildWorkspaceGraph(startDir)`

Discover workspace packages and build a dependency graph.

```typescript
async function buildWorkspaceGraph(
  startDir: string
): Promise<WorkspaceGraph>
```

### `buildReverseAdjacency(adjacency)`

Build a reverse adjacency map from a dependency graph. Maps each package to the set of packages that depend on it.

```typescript
function buildReverseAdjacency(
  adjacency: Map<string, Set<string>>
): Map<string, Set<string>>
```

### `topoSort(graph)`

Topological sort using Kahn's algorithm. Returns nodes in dependency-first order.

```typescript
function topoSort(
  graph: Map<string, Set<string>>
): string[]  // throws CycleError if cycle detected
```

### `CycleError`

Error thrown when a dependency cycle is detected during topological sort. `cycle` is one dependency path around the cycle, starting and ending with the same node (`["a", "b", "a"]`), and the message joins it with arrows: `Dependency cycle detected: a → b → a`.

```typescript
class CycleError extends Error {
  readonly cycle: string[];
}
```

## Config

### `loadKnarrConfig(projectDir)`

Load Knarr configuration from `package.json#knarr`.

```typescript
async function loadKnarrConfig(
  projectDir: string
): Promise<KnarrConfig>
```

## Utilities

### `detectPackageManager(projectDir)`

Detect the package manager by walking up the filesystem. The `packageManager`
field in `package.json` is checked first, then lockfiles are used as a fallback.

```typescript
async function detectPackageManager(
  projectDir: string
): Promise<PackageManager>  // "npm" | "pnpm" | "yarn" | "bun"
```

Within a directory, lockfile priority is pnpm > bun > yarn > npm. npm is detected
from `package-lock.json` or `npm-shrinkwrap.json`. Falls back to npm if no
`packageManager` field, lockfile, or Yarn artifact is found. Yarn can also be
detected from `.yarnrc.yml` or `.pnp.*` when no closer lockfile is present.

### `detectPackageManagerInfo(projectDir)`

Detect the package manager and return the evidence used for the decision. This
distinguishes an explicit npm project from the no-evidence npm fallback.

```typescript
async function detectPackageManagerInfo(
  projectDir: string
): Promise<PackageManagerDetection>
```

```typescript
type PackageManagerDetectionSource =
  | "packageManager" | "lockfile" | "yarnArtifact" | "default";

interface PackageManagerDetection {
  packageManager: PackageManager;
  source: PackageManagerDetectionSource;
  dir: string;
  file?: string;
}
```

## Bundler plugins

The plugins ship as their own entry points, not from `knarr`. See [docs/bundlers.md](./bundlers.md) for how to wire each one up.

### `knarr/vite`

```typescript
import knarr, { type KnarrVitePluginOptions } from "knarr/vite";

interface KnarrVitePluginOptions {
  verbose?: boolean;  // log watcher setup details (default: false, or true when KNARR_VERBOSE=1)
}

function knarr(options?: KnarrVitePluginOptions): Plugin
```

### `knarr/webpack`

```typescript
import { KnarrWebpackPlugin, type KnarrWebpackPluginOptions } from "knarr/webpack";

interface KnarrWebpackPluginOptions {
  root?: string;  // project directory holding .knarr/state.json
                  // (default: compiler.options.context, else process.cwd())
}

class KnarrWebpackPlugin {
  constructor(options?: KnarrWebpackPluginOptions);
}
```

## Types

`knarr` exports the types documented in this file: the option and result types beside the functions above, and the shared types below. `src/types.ts` is not re-exported wholesale, so a type added there stays internal until it is listed in `src/index.ts`.

Four of these are internal details, outside the stability promise in [ADR 0005](adr/0005-stability-policy-for-1-0.md): `OwnRecord` (reachable through `ConsumerState.links`, read-only to callers), `PackageJson` (the subset Knarr parses, not the full manifest), `ConsumerState.version`, and `KnarrMeta.schemaVersion`. They can change in a minor release.

```typescript
interface KnarrMeta {
  schemaVersion?: number;    // internal: store format version
  contentHash: string;
  publishedAt: string;
  activatedAt?: string;      // last publish or rollback that made this build current, unchanged publishes included
  sourcePath: string;
  buildId?: string;          // 8-char hex ID; missing in pre-buildId store entries
  replacedAt?: string;       // set on history entries: when the build stopped being live
}

interface StoreEntry {
  name: string;
  version: string;
  packageDir: string;
  meta: KnarrMeta;
}

interface LinkEntry {
  version: string;
  contentHash: string;
  linkedAt: string;
  sourcePath: string;
  backupExists: boolean;
  packageManager: PackageManager;
  buildId?: string;          // 8-char hex ID; missing in pre-buildId state files
  marked?: boolean;          // true once the injected copy carries .knarr-injected; unset on links made by 0.3.x and 1.0.0-canary.2 and earlier
  configEdits?: ConfigEdit[]; // consumer-config entries this link added, the only ones remove takes back; unset on links made by 0.3.x and 1.0.0-canary.3 and earlier
}

type ConfigEdit = "transpilePackages" | "tailwindSource";

// Internal. Null-prototype map: keys like "constructor" or "__proto__" are plain data.
type OwnRecord<V> = { [key: string]: V } & { readonly [nullPrototype]: true };

interface ConsumerState {
  version: "1";              // internal: state.json format version

  packageManager?: PackageManager;
  role?: "consumer" | "library";
  links: OwnRecord<LinkEntry>;
}

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

interface WatchOptions {
  patterns?: string[];
  buildCmd?: string;
  debounce?: number;         // debounce delay in ms (default: 500)
  cooldown?: number;         // minimum time between builds in ms (default: 500)
  notify?: boolean;          // ring the terminal bell on push success/failure
  label?: string;            // log-line prefix, e.g. the package name in dev --all
}

interface HistoryEntry {
  buildId: string;
  contentHash: string;
  publishedAt: string;
  replacedAt: string;         // when the build stopped being live; publishedAt for older entries
  sourcePath: string;
  packageDir: string;         // path to package/ dir in history
}

type PreflightSeverity = "warn" | "error";

type PreflightMode = "report" | "enforce";

type PreflightCode =
  | "NO_PACKAGE_JSON"
  | "INVALID_PACKAGE_JSON"
  | "EMPTY_FILES"
  | "MISSING_PATH"
  | "EXPORTS_PATH_MISSING"
  | "BIN_PATH_MISSING"
  | "TYPES_CONDITION_ORDER";

interface PreflightIssue {
  code: PreflightCode;
  severity: PreflightSeverity;
  message: string;
}

interface KnarrConfig {
  buildCmd?: string;
  watchPatterns?: string[];
  debounce?: number;
  cooldown?: number;
  historyLimit?: number;      // max historical builds (default: 3)
  notify?: boolean;           // terminal bell on push
}

interface WorkspacePackage {
  name: string;
  version: string;
  dir: string;
  pkg: PackageJson;
}

interface WorkspaceGraph {
  packages: WorkspacePackage[];
  adjacency: Map<string, Set<string>>;  // package name → dependency names
}

// Internal: the subset of a manifest Knarr parses, not the full package.json schema.
interface PackageJson {
  name: string;
  version: string;
  files?: string[];
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  main?: string;
  module?: string;
  exports?: unknown;
  type?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  types?: string;
  typings?: string;
  browser?: string | Record<string, string>;
  packageManager?: string;  // Corepack field, e.g. "pnpm@9.0.0"
  publishConfig?: {
    main?: string;
    module?: string;
    exports?: unknown;
    types?: string;
    typings?: string;
    browser?: string | Record<string, string>;
    bin?: string | Record<string, string>;
    directory?: string;
  };
}
```
