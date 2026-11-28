# Maintenance Loop

Knarr uses a boring-first 24/7 maintenance loop:

1. Deterministic checks find signals.
2. The loop creates or updates a labeled issue.
3. An agent or maintainer works from that issue on a branch.
4. CI, review, and a draft pull request remain the merge gate.

The loop never publishes packages and never pushes directly to `master`.

## GitHub Actions loop

`.github/workflows/maintenance-loop.yml` runs three passes:

| Pass | Schedule | Purpose |
|---|---:|---|
| Hourly sentinel | `17 * * * *` UTC | Checks the latest `CI` and `Compatibility` runs on `master` |
| Nightly health | `37 6 * * *` UTC | Runs install, lint, build, fixture builds, tests, and `npm pack --dry-run` |
| Weekly compatibility | `12 7 * * 1` UTC | Runs the package-manager compatibility smoke test |

When a pass fails, `scripts/maintenance-loop.mjs` opens or comments on a stable issue with:

- `maintenance`
- `agent:todo`
- `ci-failure`

When that pass recovers, the script comments on the issue and closes it.

You can run the loop manually from Actions -> Maintenance Loop -> Run workflow. Use `full` to run every pass.

## Agent handoff

GitHub Copilot Automations are configured in GitHub, not in this repository. To let Copilot consume the queue:

1. Open the repository on GitHub.
2. Go to Agents -> Automations -> Create new.
3. Trigger: When an issue is created.
4. Filter: `label:agent:todo label:maintenance`.
5. Tools: allow reading code, reading Actions logs, pushing branches, creating pull requests, and commenting on issues. Do not grant publish or secret-management abilities.
6. Prompt:

```text
You are maintaining Knarr. When an issue labeled agent:todo and maintenance is created, inspect the issue, linked workflow run, and repository context. Make the smallest safe fix on a branch, run the relevant verification commands from AGENTS.md, and open a draft pull request that links the issue. If the issue is not actionable, comment with the missing information and do not change code. Never publish packages, never change secrets, and never push directly to master.
```

For Codex code review, enable automatic reviews in Codex settings for this repository. Codex follows `AGENTS.md` when reviewing pull requests.

## Manual queueing

Use the "Agent maintenance task" issue template to queue a task manually. Keep tasks small and include links to logs or files. Good agent tasks are closer to "fix the failing compatibility smoke on Bun" than "improve the project."
