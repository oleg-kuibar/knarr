# Governance

Knarr has one maintainer, [@oleg-kuibar](https://github.com/oleg-kuibar). This file says who decides what, who holds each kind of access, and what happens if that person becomes unavailable.

## How decisions are made

Knarr uses a single-maintainer model. The maintainer makes the final call on every change and every release.

- Proposals and bug reports go in [GitHub issues](https://github.com/oleg-kuibar/knarr/issues). Security reports follow [SECURITY.md](SECURITY.md) instead.
- Code and docs change only through pull requests to `master`. The branch ruleset blocks direct pushes and force-pushes (see [.github/repo-settings.md](.github/repo-settings.md)).
- Design decisions that are hard to reverse are recorded with their context in [docs/adr/](docs/adr/).
- Disagreements are discussed in the issue or pull request. If they don't converge, the maintainer decides and says why in the thread.
- Planned direction is in [ROADMAP.md](ROADMAP.md).

## Roles

| Role | Responsibilities | Held by |
|---|---|---|
| Maintainer | Triages issues, reviews and merges pull requests, owns every path in [.github/CODEOWNERS](.github/CODEOWNERS), sets direction, and enforces the [Code of Conduct](CODE_OF_CONDUCT.md). | @oleg-kuibar |
| Release manager | Prepares release PRs and runs the Publish workflow per [.github/RELEASING.md](.github/RELEASING.md). Approves the `npm` environment deployment. | @oleg-kuibar |
| Security contact | Receives private vulnerability reports, assesses them, and publishes advisories per [SECURITY.md](SECURITY.md). | @oleg-kuibar |
| Repository administrator | Manages GitHub settings, rulesets, environments, and scanning, recorded in [.github/repo-settings.md](.github/repo-settings.md). | @oleg-kuibar |
| Contributor | Opens issues and pull requests that follow [CONTRIBUTING.md](CONTRIBUTING.md). | Anyone |
| Automated contributors | Dependabot opens dependency update PRs. Codex and CodeRabbit post review comments. None of them can approve or merge. | Bots |

AI review is an extra signal. It does not replace the maintainer's review, and it cannot approve a merge.

## Becoming a maintainer

The project has no second maintainer today. A contributor can become one after a record of merged pull requests that show sound judgment on the risks in the [review guidelines](AGENTS.md#review-guidelines). The current maintainer invites the person, and the change is recorded in this file and in `.github/CODEOWNERS`.

A new maintainer gets the access listed in the next section, with two-factor authentication on both GitHub and npm.

## Access continuity

The bus factor is 1. One person holds every credential below, and no backup person exists.

| Access | What it allows | Holder today | Backup |
|---|---|---|---|
| GitHub repository admin | Merge to `master`, change rulesets and environments, read private vulnerability reports, add collaborators. | @oleg-kuibar (the only collaborator) | None |
| `npm` environment required reviewer | Approve the publish job in `.github/workflows/publish.yml`. | @oleg-kuibar | None |
| npm package owner of `knarr` | Change package settings, owners, and the trusted publisher configuration on npmjs.com. | npm user `olegkuibar` (the only owner) | None |

If the maintainer becomes unavailable, people can still open issues and fork the code under the [MIT license](LICENSE). Nobody else can merge pull requests, approve a release, or answer a private security report.

To hand the project to a successor, the maintainer or GitHub would need to do the following:

1. Add the successor as a repository admin, or transfer the repository.
2. Add the successor as a required reviewer on the `npm` environment.
3. Add the successor to `.github/CODEOWNERS`.
4. Add the successor as an npm owner with `npm owner add <npm-user> knarr`.

Publishing uses npm trusted publishing, so `publish.yml` needs no npm token. Steps 1 and 2 are enough for a successor to release, as long as the trusted publisher configuration on npmjs.com is unchanged. Step 4 is needed to change that configuration or the package's owners.
