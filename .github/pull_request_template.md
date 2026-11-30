## Summary

<!-- What changed and why? -->

## Review focus

<!-- Risk areas for reviewers and AI review: store writes, symlink/junction handling, PM layouts, watch mode, config rewriting, JSON output, Windows paths, docs-only, ... -->

## Verification

<!-- e.g. pnpm lint, pnpm build, pnpm test (N passed / M skipped), pnpm compat:smoke, manual CLI smoke test -->

## Checklist

- [ ] New behavior has tests, and a bug fix has a regression test that fails without the fix ([test policy](https://github.com/oleg-kuibar/knarr/blob/master/CONTRIBUTING.md#test-policy)). Or this is docs/tooling only.
- [ ] Every commit is signed off for the [DCO](https://developercertificate.org/) (`git commit -s`).
- [ ] `pnpm lint` passes with no new `oxlint-disable`, or each one has a comment explaining why.
- [ ] Public CLI/API changes are documented in `docs/commands.md` / `docs/api.md`, and `CHANGELOG.md` has an "Unreleased" entry.
- [ ] AI review: `@codex review`, Claude Code `/knarr-review`, or a note on why it isn't needed.

## Notes

<!-- Risks, follow-ups, or migration notes -->
