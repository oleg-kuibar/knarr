# Maintenance Loop

This document defines the bounded behavior for the Knarr 24/7 maintenance automation.

## Goal

Keep the repository healthy by handling small, concrete maintenance tasks that are safe to perform without broad product decisions.

Prefer a no-op when there is no clearly actionable issue in the current checkout or available GitHub context.

## Signals To Check Each Run

Inspect these signals before deciding to change code:

- `git status --short --branch` for detached HEAD, local edits, or an already-dirty worktree
- `.github/workflows/*.yml` for obvious low-risk maintenance defects
- open GitHub issues labeled `agent:todo` when `gh` is authenticated
- recent GitHub Actions runs, especially failed `CI`, `Compatibility`, or other maintenance-relevant workflows
- the current branch and `origin/master` relationship when git metadata is available
- whether the local Node.js and pnpm toolchain is present for verification

## What Counts As Actionable

Make a change only when at least one bounded task is clear, such as:

- a small documentation or workflow repair with an obvious fix
- a narrow test or config correction tied to a specific failing run
- a low-risk maintenance issue called out by an open `agent:todo` issue
- an obvious repo-health defect discovered locally that does not require product or API decisions

Do not start speculative cleanup, refactors, dependency churn, or broad feature work from this loop.

## Guardrails

- Keep changes minimal and directly tied to the signal that triggered the run.
- Create or switch to a branch named `codex/maintenance-*` before editing files.
- Never publish packages, touch secrets, or change release credentials.
- Never push directly to `master`.
- Never merge your own PR.
- Never overwrite unrelated user changes or clean a dirty worktree destructively.
- Respect the project guidance in `AGENTS.md`, including focused verification and JSON-output safety.

## Verification

Run only the verification needed for the specific change, using the locally available toolchain:

- docs-only changes: verify file contents, links, or referenced paths as needed
- workflow or config changes: run the smallest relevant local check if one exists
- code changes: run targeted tests first, then broaden only if the touched area justifies it

If the toolchain is missing or verification cannot run locally, report that explicitly in the run summary.

## No-Op Rule

If the checked signals show no bounded maintenance task, leave the worktree unchanged and report a no-op.

Examples of valid no-op outcomes:

- no open `agent:todo` issues
- no failed maintenance-relevant workflow runs
- no obvious low-risk documentation or workflow defect in the checked files

## Run Summary Format

End each run with a concise summary covering:

- status
- signals checked
- changes made
- verification
- blockers
