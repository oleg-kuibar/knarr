# Maintenance Loop

This runbook defines the bounded checks for the Knarr 24/7 maintenance loop.

## Goal

Keep the repository healthy without creating speculative work. Prefer a no-op
when there is no specific issue to fix.

## Every Run

1. Check the local checkout state with `git status --short --branch`.
2. Inspect the maintenance-related workflow files in `.github/workflows/`.
3. Check for open GitHub issues labeled `agent:todo` when `gh` is authenticated.
4. Check recent GitHub Actions runs for new failed or cancelled runs that point
   to a concrete repository problem.
5. Review automation memory before acting so repeated no-op signals or prior
   blockers are not re-investigated from scratch.

## What Counts As Actionable

- An open `agent:todo` issue with a clear, bounded fix.
- A recent failed workflow run for `CI` or `Compatibility` that reproduces a
  repository bug or obvious config drift.
- A missing or broken maintenance artifact that the loop itself depends on.
- A small, low-risk repair discovered locally while checking the repository.

Do not make speculative refactors, release changes, or broad dependency churn.

## Guardrails

- Never publish packages.
- Never change secrets, tokens, or GitHub settings.
- Never push directly to `master`.
- Never merge your own PR.
- Never overwrite or revert unrelated user changes.
- Keep edits minimal and branch under `codex/maintenance-*`.

## Verification

- For code changes, run the narrowest relevant verification command when the
  Node/pnpm toolchain is available.
- For documentation-only changes, verify the file exists and the worktree stays
  clean aside from the intended diff.
- If the necessary toolchain is unavailable, report that as a blocker instead
  of guessing.

## Default No-Op Outcome

If there are no open `agent:todo` issues, no new actionable workflow failures,
and no obvious low-risk repair, leave the repository unchanged and record a
concise no-op summary in automation memory.
