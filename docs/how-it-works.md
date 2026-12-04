# How it works

Knarr copies files. That's basically it. Publish copies your built library into a local store, and add/push copies from the store into `node_modules/`. No symlinks, no package.json rewrites.

```mermaid
graph TB
    subgraph "Library repo"
        A[src/] --> B[dist/]
        A --> |"pnpm build"| B
    end

    subgraph "Knarr store (~/.knarr/)"
        C["store/my-lib@1.0.0/"]
        C --- C1[package/]
        C --- C2[.knarr-meta.json]
    end

    subgraph "Consumer project"
        D[node_modules/my-lib/]
        D --- D1[dist/index.js]
        D --- D2[package.json]
    end

    B -- "knarr publish<br/>(copy built files)" --> C
    C -- "knarr add<br/>(incremental copy)" --> D

    style A fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style B fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style C fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style C1 fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style C2 fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style D fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style D1 fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style D2 fill:#e65100,stroke:#ffb74d,color:#fff3e0
```

## Store

The global store lives at `~/.knarr/` (override with `KNARR_HOME` env var):

```
~/.knarr/
├── store/
│   ├── my-lib@1.0.0/
│   │   ├── package/              # Publishable files (same as npm pack)
│   │   │   ├── dist/index.js
│   │   │   ├── dist/index.d.ts
│   │   │   └── package.json
│   │   └── .knarr-meta.json      # Content hash, timestamp, source path
│   └── @scope+other-lib@2.3.1/   # Scoped: / encoded as +
│       └── ...
└── consumers.json                 # Which projects have linked which packages
```

A few things to note about the store:

- It's mutable, not content-addressed. `my-lib@1.0.0` is overwritten in-place when you re-publish. The content hash in `.knarr-meta.json` is just for skip detection ("has anything changed?").
- Scoped packages encode the `/` as `+` in directory names. `@scope/name` becomes `@scope+name`.
- `consumers.json` tracks which projects have linked which packages, so `knarr push` knows where to copy.

### `.knarr-meta.json`

```json
{
  "schemaVersion": 1,
  "contentHash": "sha256v2:a1b2c3d4...",
  "publishedAt": "2026-02-17T10:30:00.000Z",
  "activatedAt": "2026-02-17T10:30:00.000Z",
  "sourcePath": "/home/user/projects/my-lib",
  "buildId": "a1b2c3d4"
}
```

## What happens during publish

```mermaid
flowchart TD
    A[Read package.json] --> B{Has 'files' field?}
    B -- Yes --> C[Collect matching files, minus negated entries]
    B -- No --> D[Collect all files]
    C --> E[Apply .npmignore at every depth]
    D --> E
    E --> F[Always include package.json, readme, license, main, bin]
    F --> N[Never include .npmrc, lockfiles, root node_modules]
    N --> G[Compute content hash]
    G --> H{Hash matches store?}
    H -- Yes --> I["Skip (already up to date)"]
    H -- No --> J[Copy files to store]
    J --> K[Rewrite workspace: and catalog: versions]
    K --> L[Write .knarr-meta.json]

    style A fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style B fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style H fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style I fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style J fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style K fill:#00838f,stroke:#4dd0e1,color:#e0f2f1
    style L fill:#e65100,stroke:#ffb74d,color:#fff3e0
```

File resolution is `npm pack`'s: npm's own `npm-packlist` produces the list, so the store holds what a registry install would.
- If `package.json` has a `files` array, only matching files are included, and a negated entry such as `"!dist/*.map"` removes files from that set
- Otherwise, all files minus npm's exclusions
- `.npmignore` exclusions always apply, at every depth and inside a `files` directory, with `.gitignore` as the fallback when there is no `.npmignore`
- `package.json`, the root `readme`/`license`/`licence`/`copying` variants and the `main`, `browser` and `bin` targets are always included
- `.npmrc`, `node_modules` and lockfiles at the root, `.git`, `npm-debug.log`, `*.orig` and `.DS_Store` are never included, whatever `files` says
- Symlinks and Windows junctions are not followed, so a `files` entry cannot pull a file in from outside the package

If a dependency uses `workspace:*` (or `workspace:^`, `workspace:~`), Knarr rewrites it to the actual workspace package version in the store copy. `workspace:../path` becomes the version of the package at that path. If the dependency cannot be found in the workspace, Knarr leaves the specifier unchanged and warns instead of guessing a version. The `catalog:` protocol (pnpm's shared version definitions in `pnpm-workspace.yaml`) is also resolved — both `catalog:` (default catalog) and `catalog:<name>` (named catalog) specifiers get replaced with the actual version string. Your source `package.json` is never touched.

When `publishConfig.directory` is set in `package.json`, Knarr reads files from that subdirectory instead of the package root. This matches how npm/pnpm handle `publishConfig.directory` at pack time.

## Injection

knarr checks `package.json#packageManager` and then lockfiles to figure out the package manager, then uses the right copy strategy.

### npm / yarn / bun

Straightforward. Replace files in `node_modules/<pkg>/`:

```mermaid
graph LR
    Store["store/my-lib@1.0/package/"] -- "incremental copy" --> NM["node_modules/my-lib/"]
    NM --- Bin[".bin/my-cli"]

    style Store fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style NM fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style Bin fill:#00838f,stroke:#4dd0e1,color:#e0f2f1
```

Copy changed files from the store and delete files the store no longer has. Each file is written to a temp file next to it and renamed over the old one, so a bundler never reads a half-written file. The renames generate filesystem events that bundler watchers pick up.

For Bun's isolated install layout, `node_modules/<pkg>` can be a symlink into `node_modules/.bun/<pkg>@<version>/node_modules/<pkg>`. Knarr follows that symlink only when it resolves inside the consumer project's local `.bun` store. Symlinks that resolve to a global or external store are refused so Knarr does not mutate files outside the consumer install tree.

### pnpm

pnpm's `.pnpm/` virtual store makes this trickier. Knarr follows the symlink chain to find the real directory:

```mermaid
graph LR
    NM["node_modules/my-lib"] -- "symlink" --> PNPM[".pnpm/my-lib@1.0/<br/>node_modules/my-lib"]
    Store["store/my-lib@1.0/package/"] -- "incremental copy" --> PNPM

    style Store fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style PNPM fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style NM fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
```

Knarr resolves `node_modules/<pkg>` → follows the symlink into `.pnpm/` → replaces files at the real directory. The top-level symlink is preserved.

### Detection

Knarr walks up from the project directory and uses the closest package-manager evidence it finds. Within a directory, the `packageManager` field in `package.json` takes precedence when present, including Corepack-style values such as `pnpm@10.0.0` or `yarn@4.0.0`. If it is missing, Knarr falls back to lockfiles:

| Lockfile | Package manager |
|---|---|
| `pnpm-lock.yaml` | pnpm |
| `bun.lockb` or `bun.lock` | bun |
| `yarn.lock` | yarn |
| `package-lock.json` or `npm-shrinkwrap.json` | npm |

Lockfiles are checked in priority order within the nearest matching directory (pnpm > bun > yarn > npm). If no `packageManager` field or lockfile is present in a directory, `.yarnrc.yml` and `.pnp.*` files are treated as Yarn evidence before walking upward. Falls back to npm if no package-manager evidence is found.

Knarr keeps track of whether npm came from explicit evidence (`packageManager`, `package-lock.json`, or `npm-shrinkwrap.json`) or from the no-evidence fallback. This lets current npm projects override stale pnpm/Yarn link metadata, while projects with no package-manager evidence can still use their tracked link layout.

#### Yarn Berry `nodeLinker` modes

When yarn is detected, Knarr also reads `.yarnrc.yml` to determine the linker mode:

| `nodeLinker` value | Behavior |
|---|---|
| `node-modules` | Flat `node_modules/` — same as npm, works directly |
| `pnpm` | Yarn `.store/` virtual store with symlinks — Knarr follows the symlink chain |
| `pnp` | No `node_modules/` — incompatible, Knarr exits with an error |
| *(absent, `.yarnrc.yml` exists)* | Berry defaults to PnP — Knarr exits with an error |
| *(no `.yarnrc.yml`)* | Yarn Classic — flat `node_modules/`, works directly |

## Copies

```mermaid
flowchart TD
    A[copyFile with FICLONE_FORCE] --> B{Reflink supported?}
    B -- Yes --> C["Instant copy-on-write<br/>(APFS, btrfs, ReFS)"]
    B -- No --> D["Plain fs.copyFile<br/>(cached per volume)"]

    E[incrementalCopy] --> F{Size differs?}
    F -- Yes --> A
    F -- No --> K{Bytes differ?}
    K -- Yes --> A
    K -- No --> I[Skip]
    E --> J{File removed from source?}
    J -- Yes --> L[Delete from dest]

    style A fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style B fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style C fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style D fill:#e65100,stroke:#ffb74d,color:#fff3e0
    style E fill:#1565c0,stroke:#64b5f6,color:#e3f2fd
    style F fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style G fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style I fill:#2e7d32,stroke:#66bb6a,color:#e8f5e9
    style K fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style J fill:#6a1b9a,stroke:#ba68c8,color:#f3e5f5
    style L fill:#c62828,stroke:#ef5350,color:#ffebee
```

1. Each `copyFile` first probes for CoW reflink support (`COPYFILE_FICLONE_FORCE`) on the target volume. The result is cached per volume root — if reflinks aren't supported (ext4, NTFS), all subsequent copies on that volume go straight to a plain `copyFile` with no wasted syscalls. On APFS (macOS), btrfs (Linux), and ReFS (Windows), the reflink is instant and uses no additional disk space.
2. Before copying, Knarr compares file sizes: different sizes mean different content, so the file is copied. When sizes match, it compares the bytes of both files and copies only if they differ. Mtimes are not trusted, because a build can rewrite a file within the filesystem's mtime resolution. Files over 1 MB are compared in 1 MB chunks to avoid loading them into memory. Only changed files get copied, and files removed from the source get deleted from the destination. All file comparisons run in parallel, throttled to the CPU core count (at least 8).
3. Each file is copied to a `.knarr-tmp-<pid>-<uuid>` sibling and renamed onto its final path in `node_modules/`, so readers see the old file or the new one, never a partial write. The rename generates the filesystem events bundler watchers need.

## State

Each consumer project gets a `.knarr/state.json` (gitignored):

```json
{
  "version": "1",
  "links": {
    "my-lib": {
      "version": "1.0.0",
      "contentHash": "sha256v2:abc123...",
      "linkedAt": "2026-02-17T10:30:00Z",
      "sourcePath": "/home/user/my-lib",
      "backupExists": true,
      "packageManager": "npm",
      "buildId": "abc12345",
      "marked": true,
      "configEdits": ["transpilePackages", "tailwindSource"]
    }
  }
}
```

`configEdits` lists the consumer-config entries `knarr add` wrote for this link, and `knarr remove` takes back only those, so an entry you wrote yourself stays. A link made by Knarr 0.3.x or by 1.0.0-canary.3 or earlier has no `configEdits`, so `remove` leaves both entries in place and says so.

Knarr reads this file as untrusted input. A link whose name is not a package name, or whose version is not a version, cannot be turned into a store or `node_modules` path, so Knarr drops it, names it in a warning, and refuses to write the file until you remove it. Its other links keep working, which is why `knarr status`, `list`, `doctor` and `explain` still run while `knarr add` asks you to fix the file first.

Backups live in `.knarr/backups/<pkg>/`. That's the version your package manager installed, which `knarr remove` puts back. Knarr writes a `.knarr-injected` file into every package directory it injects, so it can tell its own copy from a reinstall. If your package manager reinstalled the package since the link, the marker is gone, and `remove` keeps that install and deletes the older backup. A `.knarr/backups/.previous-<pkg>` directory can appear after an interrupted backup replacement, and the next `restore`, `push` or `remove` cleans it up.

The global registry at `~/.knarr/consumers.json` maps packages to projects:

```json
{
  "version": "1",
  "consumers": {
    "my-lib": ["/home/user/app-1", "/home/user/app-2"],
    "@scope/other-lib": ["/home/user/app-1"]
  }
}
```

This lets `knarr push` know which projects to update. Paths are stored with forward slashes and compared the way the platform's filesystem compares them, so on Windows one project reached through two spellings of its path is one registration.

Knarr 0.3.x and 1.0.0-canary.6 and earlier wrote the `consumers` map alone, with no `version` field. Knarr reads that form and rewrites the file in the current form the next time it registers or unregisters a consumer. A `version` Knarr does not know means a newer Knarr wrote the file, so Knarr refuses to read or overwrite it instead of starting from an empty registry.

## Hash strategy

Incremental copy does not hash individual files. Comparing two files' bytes reads the same data hashing both would, and gives an exact answer.

The aggregate hash is computed once per publish over all files (sorted by path, length-prefixed). It uses SHA-256 because the `sha256v2:` prefix is stored in metadata, and switching algorithms would invalidate every existing store entry for no meaningful speedup.

The `buildId` is the first 8 hex characters of the content hash (after the `sha256v2:` prefix). It appears in logs and state files as a short identifier for each publish.

## Lifecycle hooks

When you run `knarr publish` (or push/dev, which call publish internally), Knarr runs lifecycle scripts from `package.json` in this order:

```
preknarr → prepack → [publish files] → postpack → postknarr
```

- `preknarr` and `postknarr` always run if defined in `scripts`
- `prepack` and `postpack` can be skipped with `--no-scripts`
- Each hook has a 30-second timeout by default. Override with `KNARR_HOOK_TIMEOUT` (milliseconds):
  ```bash
  KNARR_HOOK_TIMEOUT=60000 knarr publish
  ```
  The value must be a whole number from 1 to 2147483647. Anything else, such as `abc` or `1.5`, stops the publish with an error before the hook runs.
- A hook that times out is stopped. On Windows its whole process tree is ended; on Linux and macOS only the shell is (#104).
- Hooks run in the package directory with `stdio: inherit`, so their output is visible

## Dry-run mode

When you pass `--dry-run` to any command, Knarr skips all filesystem mutations (copies, removes, directory creation, bin links, lock acquisition, lifecycle hooks, package-manager commands) and records the skipped work centrally. Watch modes preview the initial build/push once and exit without starting file watchers.

For `knarr push --dry-run`, Knarr previews the publish/store writes and then stops before consumer injection, because the dry-run store entry was not actually written. This avoids reading a stale real store entry and showing a misleading injection preview. Commands that inject from an already-existing store entry, such as `restore`, still preview those copy mutations.

At exit, Knarr prints a grouped summary:

```
[dry-run] 14 mutation(s) would be performed:

  Copy (8):
    /path/to/store/dist/index.js → /path/to/app/node_modules/my-lib/dist/index.js
    ...
  Create directory (2):
    /path/to/store/my-lib@1.0.0/package
    ...
  Skip lock (1):
    /path/to/store/my-lib@1.0.0
  Skip lifecycle hook (1):
    /path/to/my-lib (prepack: npm run build)
  Skip command (1):
    /path/to/my-lib (npm run build)
```

With `--json`, the summary is output as structured JSON with all mutation details.

## Atomic publish

Publishing uses a two-phase write to prevent partial state:

1. Files are copied to a temporary directory (`<store-entry>.tmp-<timestamp>`)
2. The temp directory is atomically renamed to the final store path
3. If the store entry already existed, the old copy is renamed aside first, then deleted after the swap succeeds

A file lock (`withFileLock()`, using `mkdir` as an atomic lock primitive) prevents concurrent publishes of the same package from corrupting the store. The lock uses exponential backoff with stale detection — locks older than 60 seconds are considered abandoned and broken.

## Bin links

If a package has a `bin` field in `package.json`, Knarr creates executables in `node_modules/.bin/`: symlinks on Unix, `.cmd` wrappers on Windows. Cleaned up on `knarr remove`.

An entry is Knarr's to touch only when it points into the package being linked, which is how your package manager's own entry for that package looks. When the name is already taken by another package, Knarr warns and leaves that entry alone, and `knarr remove` leaves it in place too.

## Why not symlinks?

See [Comparison](comparison.md) for the full picture, but the short version:

Node.js resolves `require()` from the symlink's *real* path, not the link path. So a library and its consumer can end up with two different copies of React, and you get cryptic runtime errors ("Invalid hook call", `instanceof` returning false). Bundlers like Vite and Turbopack also scope their file watching to the project directory, so a symlink pointing outside doesn't trigger HMR.

pnpm's "injected dependencies" feature already proved that copies work for this. Knarr follows the same idea.

## Why not hardlinks?

Hardlinks sound perfect (instant, zero disk space) but they don't work here:

1. **Breaks incremental copy.** Knarr compares source and destination file contents to detect changes. Hardlinks share an inode, so modifying the source silently modifies the destination too — the contents always match, and Knarr never detects that anything changed.
2. **Breaks bundler watchers.** On macOS (FSEvents) and Windows (ReadDirectoryChangesW), modifying a file through one hardlink path does NOT notify watchers on a different path. Bundlers watching `node_modules/` would never see changes made via the store.
3. **Writes leak into the store.** A tool that rewrites a hardlinked file in place, instead of replacing it, changes the store copy and every other consumer linked to it. pnpm's own store has this risk too, so Knarr never writes through an existing file: it copies to a temp file and renames it over the target.
4. **Bundler caching.** Even if hardlinks worked perfectly, bundlers like Vite pre-bundle and cache deps, so they wouldn't re-read the files anyway.
