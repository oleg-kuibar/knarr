# Assurance case

This document argues that Knarr meets its security requirements. It covers the threat model, the trust boundaries, how the design follows established secure-design principles, and how Knarr counters common weaknesses. Every claim names the code, config, or test that backs it. What users can and cannot expect is stated in [SECURITY.md](../SECURITY.md#scope-and-trust-model). This document explains why those statements hold.

## Security requirements

Knarr is a local development CLI and library. It must:

1. Write, delete, or follow links only inside three roots: the store under `KNARR_HOME` (default `~/.knarr`), the consumer's `.knarr/`, and the resolved package target in the consumer's `node_modules`.
2. Run only the commands the user configured or linked: build commands and lifecycle scripts.
3. Never let a file that someone else wrote (a manifest, a lockfile, state from an older version) corrupt Knarr's state, alter object prototypes, or run code.
4. Never destroy the user's existing links, backups, or installed packages because a state file is corrupt.
5. Ship releases that a user can trace to a reviewed commit and a CI run.

Out of scope, as SECURITY.md says: a linked package that runs malicious code through its own build or lifecycle scripts. Linking a package means trusting its code, as with `npm install`.

## Threat model

### Assets

| Asset | Where it lives |
|---|---|
| Files outside the three write roots (home directory, other projects, system files) | The user's disk |
| Other projects that share a package manager's store | pnpm and Bun global stores, hardlinked into `node_modules` |
| The Knarr store and build history | `KNARR_HOME/store/`, `history/` per entry |
| Consumer link state and backups | `<consumer>/.knarr/state.json`, the global `KNARR_HOME/consumers.json` |
| The published `knarr` package | npm registry |

### Actors

| Actor | Capability | Goal |
|---|---|---|
| Malicious linked package | Controls its `package.json` (`name`, `version`, `files`, `bin`, `exports`), its file tree (symlinks, hardlinks), and its scripts. | Write outside the package target, plant a file in another project, or overwrite a bin shim that belongs to another package. Running code through its own scripts is in the trust model, not a threat. |
| Malicious consumer manifest or lockfile | Controls `package.json`, `pnpm-workspace.yaml` catalogs, lockfiles, `.yarnrc.yml`, and `node_modules` symlinks in a project a user opens. | Make Knarr follow a symlink out of the project, pollute a prototype through a crafted key, or crash Knarr in a way that loses state. |
| Stale or corrupt state | `.knarr/state.json` or `consumers.json` written by an older version, a crash, or a hand edit. | Not malicious, but can trigger the same failures. |
| Concurrent Knarr process | A second `knarr dev`, or the `postinstall` restore hook during an install. | Not malicious, but can race on the same files. |
| Supply-chain attacker | Compromises a dependency, a GitHub Action, or the release pipeline. | Ship malicious code inside `knarr`. |

### Entry points

- CLI arguments and flags (`src/cli.ts`, `src/commands/*.ts`).
- Environment variables: `KNARR_HOME`, `KNARR_HOOK_TIMEOUT`.
- JSON and YAML files read from linked packages and consumers: `package.json`, `pnpm-workspace.yaml`, lockfiles, `.knarr/state.json`, `consumers.json`, `.knarr-meta.json`.
- Directory trees walked during publish and inject, including symlinks.
- Consumer bundler configs rewritten by `src/utils/vite-config.ts`, `src/utils/nextjs-config.ts`, and `src/utils/tailwind-source.ts`.
- The programmatic API (`src/index.ts`) and the bundler plugins (`src/vite-plugin.ts`, `src/webpack-plugin.ts`).

## Trust boundaries

| Boundary | What crosses it | Control |
|---|---|---|
| Store under `KNARR_HOME` | Package names and versions become directory names. | `validatePackageIdentity()` in `src/utils/validators.ts` runs before any store path is built. Publish swaps whole entries by rename (`publishTempDir()` in `src/core/store.ts`, [ADR 0003](adr/0003-replace-files-by-rename.md)). Concurrent publishes of one package directory, and of one package in the store, hold `withFileLock()` (`src/utils/lockfile.ts`). |
| Consumer `.knarr/` | Link state, backups, and the generated `restore.cjs`. | All state writes go through `updateConsumerState()` in `src/core/tracker.ts`, which holds the lock and refuses to write over a corrupt file. `parseConsumerState()` and `parseConsumersRegistry()` in `src/utils/validators.ts` parse state at the boundary. |
| Resolved package target in `node_modules` | Symlinks in pnpm `.pnpm/`, Yarn `.store/`, and Bun `.bun/` layouts. | `resolveInjectionTarget()` in `src/core/injector.ts` follows the link, then checks that the real path stays inside the expected virtual store with `isPathInside()` and that the directory belongs to the package with `validateResolvedPackageIdentity()` ([ADR 0004](adr/0004-name-only-identity-for-direct-links.md)). Files are written to a temp sibling and renamed, never written through. |
| Child processes | Build commands, lifecycle scripts, package-manager installs. | Only `src/utils/shell.ts` may import `child_process`. `spawnShell()` runs only command lines the user configured. `spawnCommand()` runs an executable with an argument list and quotes each argument on Windows. Lifecycle hooks time out after 30 seconds, or a validated `KNARR_HOOK_TIMEOUT` (`hookTimeoutMs()` in `src/core/publisher.ts`). |
| CI and the publish pipeline | Source, dependencies, and the release tarball. | `.github/workflows/publish.yml` builds and tests in a read-only `verify` job. A separate `publish` job holds the OIDC credential, runs no repository or dependency code, checks the tarball's SHA-256, and runs behind the approval-gated `npm` environment with egress limited by harden-runner. |

## Secure design principles

The design follows the principles of Saltzer and Schroeder.

| Principle | How Knarr applies it | Evidence |
|---|---|---|
| Economy of mechanism | One module owns each dangerous operation: disk writes (`src/utils/fs.ts`), JSON parsing (`src/utils/json.ts`), and process spawning (`src/utils/shell.ts`). The package has no runtime `dependencies`. | `.oxlintrc.json` (`knarr/no-direct-fs-write`, `no-restricted-properties`, `no-restricted-imports`); `scripts/verify-pack.mjs` fails on any runtime dependency. |
| Fail-safe defaults | A corrupt state file stops the command instead of being replaced. A config too complex to parse gets manual instructions instead of a rewrite. A destructive prompt without a TTY exits 1. The restore hook is a no-op without `.knarr/`. | `updateConsumerState()` in `src/core/tracker.ts`; `isComplexConfig()` in `src/utils/vite-config.ts`; `ensureRestoreHook()` in `src/utils/init-helpers.ts`; tests in `src/__tests__/tracker.test.ts` and `src/__tests__/adoption.test.ts` ("corrupt consumers registry"). |
| Complete mediation | Every write checks dry-run mode and is recorded. Every untrusted JSON value is parsed to `unknown` and narrowed. Every symlink target is checked after resolution, each time Knarr injects. | `isDryRun()` and `recordMutation()` in `src/utils/logger.ts` and `src/utils/dry-run.ts`; `src/utils/json.ts`; `resolveInjectionTarget()` in `src/core/injector.ts`. |
| Open design | The source, the security model, and the release pipeline are public. Security does not depend on secrecy. | [SECURITY.md](../SECURITY.md); `.github/workflows/`; npm provenance on every release. |
| Separation of privilege | Publishing needs a merged PR on `master`, a passing `verify` job, and a separate approval in the `npm` environment. | `.github/workflows/publish.yml`; [.github/repo-settings.md](../.github/repo-settings.md). With one maintainer, one person holds all of these. See [GOVERNANCE.md](../GOVERNANCE.md). |
| Least privilege | Knarr writes only inside its three roots. Every workflow starts from `permissions: {}`, and each job asks only for what it needs. The publish job has only `id-token: write` and no long-lived token. | `AGENTS.md` (filesystem scope); `.github/workflows/*.yml`; zizmor runs on every workflow change (`.github/workflows/zizmor.yml`). |
| Least common mechanism | Injection never writes through an existing file, so the pnpm and Bun stores that hardlink installed files stay untouched. Temp files carry the process ID and a random UUID, so concurrent runs don't collide. | [ADR 0003](adr/0003-replace-files-by-rename.md); `randomUUID()` in `src/utils/fs.ts`; test "replaces a hardlinked destination without writing through to its other links" in `src/utils/__tests__/fs.test.ts`. |
| Psychological acceptability | `--dry-run` shows every change before it happens. Error messages name the fix. Lint messages name the replacement function and file. | `--dry-run` on every command ([docs/commands.md](commands.md)); `src/__tests__/lint-rules.test.ts` asserts that each lint message names the fix. |

## Countering common weaknesses

Knarr is written in TypeScript on Node.js, which is memory-safe. The weaknesses that matter are those of a tool that reads untrusted files and writes to disk. The table maps each to its CWE and to what enforces the control.

| Weakness | Control | Enforced by |
|---|---|---|
| CWE-22 Path traversal | `validatePackageIdentity()` allowlists npm package names and SemVer versions, and rejects `..`, separators, and control characters. `resolvePackFiles()` hands the list to npm's own `npm-packlist`, which neither resolves a `files` pattern outside the package directory nor follows a symlink or Windows junction out of it. Bin names with separators are skipped. | Runtime checks in `src/utils/validators.ts`, `src/utils/pack-list.ts`, `src/utils/bin-linker.ts`. Tests: "rejects traversal and separator input" (`src/utils/__tests__/paths.test.ts`), "files entry escaping the package directory" and "D4 files entry reached through a link out of the package" (`src/utils/__tests__/pack-list.test.ts`, both compared against `npm pack --dry-run --json`), "skips bin entries that escape the package directory" (`src/utils/__tests__/bin-linker.test.ts`), "throws when package identity would escape store paths" (`src/__tests__/e2e.test.ts`), and a fast-check property test in `src/utils/__tests__/validators.fuzz.test.ts`. |
| CWE-59 Link following | Symlinks into a virtual store are followed to the real path, which must stay inside the consumer's virtual store and belong to the package. The top-level symlink is never replaced. | `isPathInside()` and `validateResolvedPackageIdentity()` in `src/core/injector.ts`. Tests in `src/__tests__/integration.test.ts`: "refuses pnpm symlinks that resolve outside the consumer virtual store", "refuses bun isolated symlinks outside the local .bun store", "refuses stale yarn pnpm-linker symlinks to another package". |
| CWE-62 Hard link | Injection writes to a temp sibling and renames it over the target, so a hardlink to a package manager's store is replaced, not written through. | [ADR 0003](adr/0003-replace-files-by-rename.md); test in `src/utils/__tests__/fs.test.ts`. |
| CWE-78 OS command injection | Untrusted values never reach a shell string. `spawnCommand()` passes an argument list, and on Windows quotes each argument with `quoteWindowsArg()`. | Lint: `no-restricted-imports` on `child_process` outside `src/utils/shell.ts`. Test: "quotes cmd.exe arguments with spaces, quotes, and metacharacters" (`src/utils/__tests__/shell.test.ts`). |
| CWE-94 and CWE-95 Code injection | No `eval`, `new Function`, or string timers. | Lint: `no-eval`, `no-new-func`, `typescript/no-implied-eval` in `.oxlintrc.json`. |
| CWE-1321 Prototype pollution | Objects keyed by untrusted strings are null-prototype `OwnRecord<V>` values built by `ownRecord()`. The type is branded, so a `{}` literal does not type-check as one. | Type: `OwnRecord` in `src/types.ts`; `src/utils/json.ts`. Lint: `no-proto`, `no-extend-native`, `no-prototype-builtins`. Tests: "keeps a __proto__ key as plain data" (`src/utils/__tests__/json.test.ts`), "parseCatalogs prototype safety" (`src/utils/__tests__/workspace.test.ts`), "registers a package named like an Object.prototype member" (`src/__tests__/tracker.test.ts`). |
| CWE-502 Deserialization of untrusted data | Knarr reads only JSON and YAML data, never serialized code. JSON is parsed to `unknown` and narrowed by guards. | Lint: `no-restricted-properties` bans `JSON.parse` outside `src/utils/json.ts`; `typescript/no-explicit-any` and `typescript/no-unsafe-*`. Test: "JSON.parse points at the json helpers" (`src/__tests__/lint-rules.test.ts`). |
| CWE-20 Improper input validation | State files are parsed by `parseConsumerState()` and `parseConsumersRegistry()`. A file that fails to parse is treated as corrupt, and Knarr refuses to overwrite it. A `version` field Knarr does not know marks a file a newer release wrote, which Knarr also refuses to overwrite. | `src/utils/validators.ts`, `src/core/tracker.ts`. Tests: "treats an array registry as corrupt", "refuses to write over a file a newer Knarr wrote" (`src/__tests__/tracker.test.ts`). |
| CWE-367 TOCTOU race | State updates read and write under one lock. Bin shim ownership is checked and read through a single file handle. Store entries and injected files appear by rename. | `withFileLock()` in `src/utils/lockfile.ts`; `binFileBelongsToPackage()` in `src/utils/bin-linker.ts`. Test: "concurrent locking: two concurrent writes don't corrupt data" (`src/utils/__tests__/lockfile.test.ts`). |
| CWE-400 Uncontrolled resource consumption | Parallel file work is capped by `pLimit()`. Consumer injections run at most 4 at a time. Lifecycle hooks time out. Build history keeps 3 entries by default. Stale locks expire. | `src/utils/concurrency.ts`; `src/core/push-engine.ts`; `hookTimeoutMs()` in `src/core/publisher.ts`; `DEFAULT_HISTORY_LIMIT` in `src/core/history.ts`; `src/utils/lockfile.ts`. |
| CWE-835 Infinite loop | `dev --all` cascades rebuilds through an idle, building, and queued state machine, so a trigger during a build queues one rebuild instead of looping. The watcher skips the package's own build output. | `src/core/watch-orchestrator.ts`; `readOutputDirs()` in `src/core/push-engine.ts`. Tests in `src/__tests__/watch-orchestrator.test.ts` and `src/__tests__/watch-config.test.ts`. |
| CWE-338 Weak random values | Temp names use `randomUUID()` from `node:crypto`. | Lint: `no-restricted-properties` bans `Math.random`. |
| CWE-829 Untrusted functionality (supply chain) | Actions are pinned to commit SHAs. Dependencies wait 7 days after release, may not run install scripts, and must come from the registry. The tarball is checked against a file allowlist. | `.github/workflows/*.yml` and zizmor; `pnpm-workspace.yaml` (`minimumReleaseAge`, `allowBuilds`, `blockExoticSubdeps`, `trustPolicy`); `scripts/verify-pack.mjs`; `.github/workflows/dependency-review.yml`; OpenSSF Scorecard (`.github/workflows/scorecard.yml`). |
| CWE-532 Sensitive data in logs | Knarr does not log environment variables, tokens, or file contents. | Rule in `AGENTS.md` ("Errors"). Docs only, with no automated check. |

## Input validation

Knarr validates untrusted input at the boundary, then trusts the types inside.

- Package names must match npm's lowercase name pattern, and versions must match SemVer 2.0 (`PACKAGE_NAME_RE` and `SEMVER_RE` in `src/utils/validators.ts`). Anything else is rejected before it becomes part of a path.
- `src/utils/bin-linker.ts` rejects bin command names that are empty, `.` or `..`, or contain separators, `:` or control characters, and allowlists shebang interpreters. An unsafe interpreter token falls back to `node`.
- Package-manager values in link state must be one of `npm`, `pnpm`, `yarn`, or `bun` (`isLinkEntry()` in `src/utils/validators.ts`).
- JSON fields are read with typed accessors (`stringField`, `objectField`, `stringRecordField`, `asPackageJson` in `src/utils/json.ts`), so a field of the wrong type reads as missing.

## Hardening

- TypeScript strict mode with `noUncheckedIndexedAccess` (`tsconfig.json`). The non-null assertion `!` is banned in `src/`.
- Type-aware oxlint with `denyWarnings`. A suppression must give a reason (`knarr/require-suppression-reason`), and an unused suppression fails lint.
- `--json` output reaches stdout only through `output()` in `src/utils/output.ts` (`no-console`, `knarr/no-stdout-write`), so diagnostics can't corrupt machine-readable output.
- CI runs lint, build, and tests on Linux, Windows, and macOS with Node 22, 24, and 26 (`.github/workflows/ci.yml`). It fails on any `pnpm audit` advisory.
- GitHub settings add CodeQL, secret scanning with push protection, and Dependabot security updates ([.github/repo-settings.md](../.github/repo-settings.md)).
- Releases carry npm registry signatures and Sigstore provenance. See [Verifying a release](../SECURITY.md#verifying-a-release).

## Residual risks

- A linked package's build and lifecycle scripts run with the user's permissions. That is by design and documented in SECURITY.md.
- One maintainer holds every release and admin credential. Separation of privilege in the publish pipeline protects against a compromised dependency, not against a compromised maintainer account. See [GOVERNANCE.md](../GOVERNANCE.md#access-continuity).
- The rule against logging secrets is enforced by review only.
