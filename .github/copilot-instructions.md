# Copilot Instructions

Follow the project guidance in `AGENTS.md`.

For automated maintenance work:

- Use `docs/maintenance-loop.md` as the handoff protocol.
- Work from issues labeled `agent:todo` and `maintenance`.
- Make minimal changes on a branch and open a draft pull request.
- Run the relevant verification commands from `AGENTS.md` when the toolchain is available.
- Never publish packages, change secrets, push directly to `master`, or bypass CI/review.
