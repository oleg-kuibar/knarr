# Follow semver for a named public surface from 1.0 on

Knarr 1.0 promises that scripts, configs, and code written against one 1.x release keep working on every later 1.x release. Before 1.0 a breaking change bumped the minor version. From 1.0 on it bumps the major version.

## What the promise covers

A breaking change to any of these needs a new major version:

- **Commands and flags.** The command names, their flags, and what each flag does, as listed in [commands.md](../commands.md) and `knarr <command> --help`. `gc` stays an alias of `clean`. A flag a command does not list is a usage error that exits 1, so removing or renaming a flag is a breaking change. Adding one is not.
- **Exit codes.** `0` means the command did what was asked. Any other code means it did not.
- **`--json` output.** The shape documented for each command in [commands.md](../commands.md). Every documented key is present on every path, and its type doesn't change. Adding a key is not a breaking change, so parsers must ignore keys they don't know. A usage error prints nothing on stdout.
- **The programmatic API.** The exports of `knarr`, `knarr/vite`, and `knarr/webpack`. For `knarr`, the function signatures and the types listed in [api.md](../api.md). For the two plugins, the plugin options documented in [bundlers.md](../bundlers.md), which is the only place they are specified. A type that `api.md` does not list is internal, even if the bundled declarations reach it.
- **Configuration.** The `package.json#knarr` fields and the environment variables listed in [commands.md](../commands.md).
- **On-disk state.** A 1.x release reads the store (`~/.knarr/`), the consumer registry, and each consumer's `.knarr/state.json` written by any earlier 1.x release. `state.json` and `~/.knarr/consumers.json` each carry a `version` field. A change to any of these formats must keep reading the old one, and must leave a file whose `version` it does not know untouched rather than overwrite it.
- **Node.js support.** The Node.js major lines that `package.json#engines` accepts. Dropping a line is a breaking change, unless that line has reached end of life. Raising the minimum minor or patch release within a line that stays supported is not: users stay on the same line and fix it with an in-line Node.js update, as in 1.1.0.

## What it does not cover

These can change in a minor or patch release:

- Human-readable output: wording, colors, layout, spinners, and `--verbose` logs. Scripts should use `--json`.
- Default values for timing, such as the watch debounce and cooldown, and the default history limit.
- The file layout inside the store and inside `.knarr/`, as long as Knarr still reads what earlier 1.x releases wrote.
- Anything not exported from the three entry points, and anything documented as internal.
- Prereleases. Versions such as `1.1.0-canary.0` or `1.1.0-rc.1` publish under a dist-tag named after their identifier (`canary`, `rc`) and carry no promise.

## Deprecation

A feature that will be removed is deprecated first. It keeps working, prints a warning that names the replacement, and is listed under "Deprecated" in `CHANGELOG.md`. It is removed in the next major release, no sooner than one minor release after the deprecation.

## Security fixes

Security fixes ship as patch releases on the latest 1.x minor. A fix that can't be made without a breaking change ships in a new major, and the advisory says so. See [SECURITY.md](../../SECURITY.md).
