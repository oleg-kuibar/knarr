# Maintenance Loop

This document defines the expected behavior for the recurring Knarr maintenance
automation.

## Goal

Keep the repository healthy with small, bounded maintenance work. Prefer a
no-op when there is no clear actionable issue.

## Signals To Check Each Run

1. Inspect `git status --short --branch` and do not overwrite unrelated local
   changes.
2. Review the workflow files in `.github/workflows/`.
3. Check locally available GitHub context when `gh` is authenticated:
   - Open issues labeled `agent:todo`
   - Recent failed workflow runs
   - Open pull requests only when they surface a concrete maintenance task
4. Check prior automation memory before repeating work.

## What Counts As Actionable

Make changes only for a specific bounded maintenance issue or an obvious
low-risk repair, such as:

- A broken workflow or config with a clear local fix
- A missing maintenance document or command help that the automation depends on
- A small test or docs repair needed to keep existing behavior verifiable

Prefer no changes when the only signals are green CI, empty `agent:todo`
queues, or broad cleanup ideas without a concrete defect.

## Guardrails

- Never publish packages.
- Never change secrets or credentials.
- Never push directly to `master`.
- Never merge your own pull request.
- Never overwrite unrelated user changes.
- Keep changes minimal and scoped to the maintenance issue.
- Use a branch name under `codex/maintenance-*`.

## Verification

Run the smallest relevant verification for the touched area when the local
Node.js and pnpm toolchain is available.

Examples:

- Docs-only change: `git diff --check`
- Workflow-only change: syntax review plus any targeted validation available
- Code change: the narrowest relevant `pnpm` test, lint, or build command

## Run Summary

End every run with a concise summary covering:

- Status
- Signals checked
- Changes made
- Verification
- Blockers
