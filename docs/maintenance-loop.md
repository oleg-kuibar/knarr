# Maintenance Loop

This document defines the expected behavior for the Knarr maintenance
automation loop.

## Goal

Keep the repository healthy with small, low-risk maintenance changes. Prefer a
no-op when there is no clear bounded task.

## Signals To Check Each Run

Inspect these signals before making changes:

1. Worktree state with `git status --short --branch`.
2. Local maintenance workflow files in `.github/workflows/`.
3. Open issues labeled `agent:todo` when GitHub CLI is authenticated.
4. Recent workflow runs, especially failures, when GitHub CLI is authenticated.
5. Local automation memory from prior runs to avoid repeating the same work.

Use codebase-memory indexing for repository discovery before falling back to
ad-hoc file search. Re-index the current worktree when it is not already
indexed or when the graph is stale.

## What Counts As Actionable

Make a change only when at least one of these is true:

- A specific issue or failed workflow points to a bounded repair.
- A referenced maintenance file or workflow contract is missing or clearly
  broken.
- There is an obvious low-risk fix with narrow scope and straightforward
  verification.

Do not start speculative refactors, broad cleanup, dependency churn, or
behavioral changes without a concrete maintenance signal.

## Guardrails

- Keep changes minimal and local to the maintenance issue.
- Create a branch named `codex/maintenance-*` before editing.
- Never publish packages.
- Never change secrets, tokens, or repository settings.
- Never push directly to `master`.
- Never merge your own pull request.
- Never overwrite unrelated user changes in a dirty worktree.

If the checkout is detached, create a fresh maintenance branch from the current
HEAD before making changes.

## Verification

Run only the verification commands relevant to the touched area, and only when
the local Node.js and pnpm toolchain is available.

Examples:

- `git diff --check` for doc-only or small text changes.
- `pnpm lint` for TypeScript or API-surface changes.
- `pnpm test` when behavior changes cross tested code paths.

Prefer the smallest command set that gives a real signal for the change you
made.

## Run Summary

End each run with a concise summary that includes:

- Status.
- Signals checked.
- Changes made.
- Verification performed.
- Blockers or reasons for a no-op.

If no bounded task is present, explicitly say that the run was a no-op and list
the signals that were checked.
