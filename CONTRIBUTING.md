# Contributing

Bug reports and feature requests go in [GitHub issues](https://github.com/oleg-kuibar/knarr/issues). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

New to the project? Look for issues labeled [`good first issue`](https://github.com/oleg-kuibar/knarr/labels/good%20first%20issue). [GOVERNANCE.md](GOVERNANCE.md) explains who decides and how, and [ROADMAP.md](ROADMAP.md) shows where the project is heading.

## Development setup

```bash
git clone https://github.com/oleg-kuibar/knarr.git
cd knarr
pnpm install
pnpm build

# e2e fixtures (they use npm, not pnpm)
(cd examples/packages/api-client && npm ci && npx tsup)
(cd examples/packages/ui-kit && npm ci && npx tsup)
```

### Running locally

```bash
# Install the local CLI globally for testing (pnpm 11+ removed `pnpm link --global`)
pnpm add -g .

# Now you can use `knarr` anywhere
knarr --help
```

### Scripts

| Command | What it does |
|---|---|
| `pnpm build` | Build with tsdown |
| `pnpm dev` | Build in watch mode |
| `pnpm test` | Run tests |
| `pnpm test:coverage` | Run tests with v8 coverage and enforce the thresholds in `vitest.config.ts` (CI runs this) |
| `pnpm test:watch` | Run tests in watch mode |
| `pnpm bench` | Run benchmarks |
| `pnpm compat:smoke` | Install the packed CLI into real npm, pnpm, Yarn, and Bun apps plus Vite, Webpack, rspack, and Next builds (run `pnpm build` first) |
| `pnpm lint` | Strict type-check (source and tests), then oxlint secure-coding rules |
| `pnpm lint:fix` | Auto-fix oxlint issues |

## Requirements

- Node.js 22.22.2+, 24.15+, or 26+ (`package.json#engines`)
- pnpm 12 (pinned in `package.json#packageManager`). Node 22 and 24 bundle corepack, so `corepack enable` is enough. On Node 25+, run `npm i -g corepack && corepack enable` first.
- On Windows, symlink-based tests need Developer Mode (or an elevated shell). Without it they are reported as skipped. CI runs them.

## Project structure

```
src/
|-- cli.ts                # Entry point, citty command routing
|-- commands/             # CLI command definitions (one file per command)
|-- core/                 # Core logic (publisher, injector, store, tracker, watcher)
|-- utils/                # Shared utilities (fs, hash, paths, package-manager, pack-list, bin-linker, shell)
|-- vite-plugin.ts        # Vite plugin entry (exported as knarr/vite)
|-- webpack-plugin.ts     # Webpack/rspack plugin entry (exported as knarr/webpack)
|-- types.ts              # Shared TypeScript types
`-- index.ts              # Public API exports
```

See [How it works](docs/how-it-works.md) for details on the store, injection, and copy strategy.

## Testing

Tests use [vitest](https://vitest.dev/). `pnpm test:coverage` enforces 90% statement, line, and function coverage and 80% branch coverage (`vitest.config.ts`), and CI runs it on every pull request.

### Test layers

| Layer | Location | What it tests |
|---|---|---|
| Unit | `src/utils/__tests__/*.test.ts` | Individual utilities in isolation |
| Integration | `src/__tests__/integration.test.ts` | Core APIs (publish, inject, store) using temp dirs |
| E2E | `src/__tests__/e2e.test.ts` | Full CLI flows using real fixtures from `examples/packages/` |
| Watcher | `src/__tests__/watcher.test.ts` | Real chokidar watching, debounce, and ignore rules |
| Standalone emulation | `src/__tests__/standalone-emulate.test.ts` | Real package manager install + CLI invocation |
| Benchmarks | `src/__tests__/*.bench.ts`, `src/utils/__tests__/*.bench.ts` | Performance measurements (run with `pnpm bench`; Vitest 5 `({ bench })` test-context API) |

### Running e2e tests

The e2e tests require example packages to be built first:

```bash
cd examples/packages/api-client && npm ci && npx tsup
cd ../ui-kit && npm ci && npx tsup
cd ../../..
pnpm test
```

### `examples/` directory

| Directory | Purpose |
|---|---|
| `examples/packages/` | Test fixture packages (`api-client`, `ui-kit`) - used by e2e tests |
| `examples/standalone/` | Package manager demo apps (npm, pnpm, yarn, bun) for manual testing |
| `examples/monorepo/` | Workspace example with multiple packages |

### Writing tests

- Tests use `KNARR_HOME` env var to redirect the store to a temp directory
- Each test creates fresh temp dirs and cleans up in `afterEach`
- Prefer testing through the core module APIs rather than CLI
- Tests that create symlinks use `it.skipIf(!canCreateSymlinks)` from `src/__tests__/helpers/symlinks.ts`
- Run one file with `pnpm vitest run <file>`, or one test with `-t "suite > test"`

### Test policy

Every pull request that changes behavior must include tests. A reviewer will not merge it otherwise.

- New functionality comes with tests that exercise it through the code's public behavior: a CLI command, an exported function, or a core module API.
- Every bug fix comes with a regression test that fails on the code before the fix and passes after it.
- Every security fix gets a regression test too (see [AGENTS.md](AGENTS.md#secure-coding)).
- Docs-only and tooling-only changes need no tests. Say so in the pull request.

CI runs the full suite on Linux, Windows, and macOS for every pull request to `master` (`.github/workflows/ci.yml`).

## Submitting changes

1. Fork the repo and create a branch from `master`.
2. Make your changes, following the [coding standards](#coding-standards).
3. Add tests as the [test policy](#test-policy) requires.
4. Run `pnpm lint && pnpm build && pnpm test`.
5. Sign off each commit (see [Sign your commits](#sign-your-commits)).
6. Open a pull request and fill in the template.

### Sign your commits

Sign off each commit to certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote the change, or you have the right to submit it under the project's MIT license. Add the sign-off with `git commit -s`, which appends a line like this:

```
Signed-off-by: Your Name <you@example.com>
```

To sign off commits you already made on your branch, run `git rebase --signoff master`.

## Code review

Every change reaches `master` through a pull request that the maintainer reviews. The branch ruleset and `.github/CODEOWNERS` enforce this (see [.github/repo-settings.md](.github/repo-settings.md)). Required CI checks must pass before a merge.

Reviewers check that:

- The change does what the pull request says, and nothing else.
- It follows the [test policy](#test-policy). Bug fixes include a regression test.
- It follows the [coding standards](#coding-standards), with no new lint suppression that lacks a reason.
- It doesn't risk the problems in the [review guidelines](AGENTS.md#review-guidelines): data loss, stale state, writes outside the intended roots, broken `--dry-run`, Windows path handling, or watch-mode loops.
- Public CLI or API changes update `docs/commands.md` or `docs/api.md` and add a `CHANGELOG.md` "Unreleased" entry.

A change is ready to merge when CI passes, every review thread is resolved, and the maintainer approves it.

## AI-assisted review

Shared agent guidance lives in [AGENTS.md](AGENTS.md). Codex reads it directly, and Claude Code loads it through [CLAUDE.md](CLAUDE.md), which only imports `AGENTS.md`; put Claude-specific guidance in `AGENTS.md` too. Keep repeated review feedback there, not only in one-off comments, so every tool applies it.

| Tool | How to run it | Definitions |
|---|---|---|
| Codex on GitHub | Comment `@codex review` on the PR (or enable automatic reviews) | `AGENTS.md` "Review guidelines" |
| Codex CLI/app | `codex review --uncommitted`, or ask it to spawn `knarr_pr_mapper`, `knarr_reviewer`, and `knarr_docs_checker` against `master` | `.codex/agents/` |
| Claude Code | `/knarr-review` (reviewer and docs checker in parallel), `/verify` (local gate), `/upgrade-deps`, `/release` | `.claude/agents/`, `.claude/skills/` |
| CodeRabbit | Automatic on PRs | `.coderabbit.yaml` |

Treat AI feedback as an extra maintainer signal. Human review and CI still decide whether a change is ready.

Maintainer setup for Codex: set up Codex cloud for `oleg-kuibar/knarr` and enable Code review for the repository in Codex settings.

## Releasing

Maintainers follow [.github/RELEASING.md](.github/RELEASING.md). In Claude Code, `/release <version>` walks through it. Publishing uses npm trusted publishing (OIDC) from the `npm` environment, so no token secret exists.

## Coding standards

Contributions must follow these standards. `pnpm lint` checks most of them, and CI runs it on every pull request to `master`, so a change that breaks them can't merge.

- The TypeScript compiler settings in `tsconfig.json`, checked by `tsc` in `pnpm lint`.
- The oxlint rules in `.oxlintrc.json` and the project plugin `lint/knarr-plugin.mjs`, checked by oxlint in `pnpm lint`.
- The secure-coding rules in [AGENTS.md](AGENTS.md#secure-coding) and the rules for changes in [AGENTS.md](AGENTS.md#rules-for-changes).
- The formatting in `.editorconfig`: two-space indents, LF line endings, UTF-8, and a final newline. No tool checks this one, so configure your editor to apply it.

In short:

- TypeScript strict mode plus `noUncheckedIndexedAccess`, `noUnusedLocals`/`Parameters`, `noImplicitReturns`/`Override`. Tests are type-checked too, and the public API uses `isolatedDeclarations` (`tsconfig.dts.json`).
- Secure-coding rules (untrusted JSON, processes, async safety, and more) are in [AGENTS.md](AGENTS.md#secure-coding) and enforced by `pnpm lint`.
- ESM (`type: "module"`)
- No default exports (except CLI commands for citty)
- Use `consola` for user-facing output
- Use `pc` from `src/utils/colors.ts` (Node's `util.styleText`) for terminal colors
