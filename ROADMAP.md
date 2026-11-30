# Roadmap

This is the direction for December 2026 through November 2027. It is not a commitment. Knarr has one maintainer (see [GOVERNANCE.md](GOVERNANCE.md)), so dates and order can change. Each item names the evidence in the repository that it comes from.

The issue tracker had no open issues when this was written. New issues can change the order below.

## Ship 1.0

- Publish `1.0.0-canary.0` under the `canary` dist-tag, then the stable `1.0.0`. From 1.0 on, breaking changes need a major release ([stability policy](docs/adr/0005-stability-policy-for-1-0.md)).

## Keep the core workflow correct

Knarr's purpose stays the same: copy a package's publishable files into a real app's `node_modules/` and keep them in sync. Most work goes to correctness and data safety in publish, inject, push, and watch.

- Ship the fix in the `CHANGELOG.md` "Unreleased" section. `knarr remove` checks bin shim ownership through one file handle.
- Keep the package managers and bundlers listed in the README compatibility table working. `pnpm compat:smoke` and the Compatibility workflow test them against real installs.
- Keep the Node.js support floor tied to bundled dependencies. The floor is 22.22 because of chokidar 6 (see `AGENTS.md`), and CI tests Node 22, 24, and 26.

## Harden the project

- Make the hardened CI checks required on `master`, as listed under "Pending" in [.github/repo-settings.md](.github/repo-settings.md).
- Require signed commits on `master`, as listed under "Next" in [.github/repo-settings.md](.github/repo-settings.md).
- Earn the OpenSSF Best Practices badge at the Passing and Silver levels. The [assurance case](docs/assurance-case.md) and [GOVERNANCE.md](GOVERNANCE.md) are part of that work.
- Raise the bus factor above 1 by adding a second person with repository and npm access. [GOVERNANCE.md](GOVERNANCE.md) lists what that person would need.

## Open questions

- None right now. The 1.0 [stability policy](docs/adr/0005-stability-policy-for-1-0.md) settled the API and versioning questions.

## Not planned

- Yarn Plug'n'Play. It has no `node_modules/`, so Knarr's copy model does not apply ([docs/faq.md](docs/faq.md)).
- Use in CI pipelines. Knarr is for local development, and [docs/ci-cd.md](docs/ci-cd.md) recommends canary releases for CI.
