# Maintenance Loop

Contributor-facing guidance for the Knarr 24/7 maintenance automation. Prefer a clean no-op when there is no bounded task.

## Goal

Keep the repository healthy with the smallest safe change. The loop should only act on a specific actionable maintenance issue or an obvious low-risk repair.

## Check Each Run

1. Read the automation memory file first to avoid repeating recent work.
2. Inspect `git status --short --branch` and do not disturb unrelated user changes.
3. Review the GitHub workflow files in `.github/workflows/`.
4. Check locally available GitHub context when `gh` is authenticated:
   - Open issues labeled `agent:todo`
   - Recent failed workflow runs
   - Open PRs only when they reveal a bounded maintenance task
5. Prefer `codebase-memory-mcp` for code discovery. Index the current worktree first when needed.

## When To Change Code

Make a change only when one of these is true:

- A workflow failure has a clear local fix.
- An `agent:todo` issue describes a bounded task.
- There is an obvious low-risk repair, such as missing automation guidance or a small docs/config inconsistency.

If there is no clear bounded task, leave the worktree unchanged and report a no-op.

## Guardrails

- Keep diffs minimal and local to the issue.
- Use a branch named `codex/maintenance-*` for any change.
- Never publish packages.
- Never change secrets or release credentials.
- Never push directly to `master`.
- Never merge your own PR.
- Never overwrite unrelated user changes.

## Verification

Run the relevant verification for the touched area when the toolchain is available:

- Docs-only change: `git diff --check`
- Workflow-only change: inspect YAML carefully and run any available lightweight validation
- Code change: run the narrowest relevant `pnpm` command first, then broaden only if needed

## Run Summary

End each run with a concise summary covering:

- Status
- Signals checked
- Changes made
- Verification
- Blockers
