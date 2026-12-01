import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import listCommand from "../commands/list.js";
import removeCommand from "../commands/remove.js";
import restoreCommand from "../commands/restore.js";
import statusCommand from "../commands/status.js";
import updateCommand from "../commands/update.js";
import { exists } from "../utils/fs.js";
import {
  createSandbox,
  destroySandbox,
  linkLib,
  runCli,
  type CliRun,
  type Sandbox,
} from "./helpers/cli.js";

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  await destroySandbox(sb);
});

const statePath = () => join(sb.consumer, ".knarr", "state.json");

async function writeState(content: string): Promise<void> {
  await mkdir(join(sb.consumer, ".knarr"), { recursive: true });
  await writeFile(statePath(), content);
}

const unresolvableLink = JSON.stringify({
  version: "1",
  links: {
    "odd-lib": {
      version: "not-semver",
      contentHash: "sha256:abc",
      linkedAt: "2026-01-01T00:00:00.000Z",
      sourcePath: "/src/odd-lib",
      backupExists: false,
      packageManager: "npm",
    },
  },
});

const BROKEN_STATE: [label: string, content: string, message: RegExp][] = [
  ["invalid JSON", "{not json", /state\.json is corrupt\./],
  [
    'a "version" no Knarr of this generation wrote',
    JSON.stringify({ version: "2", links: {} }),
    /was written by a newer version of Knarr\./,
  ],
  [
    "a link whose name and version Knarr cannot resolve",
    unresolvableLink,
    /holds entries Knarr cannot use\./,
  ],
];

const COMMANDS: [
  label: string,
  run: (cwd: string) => Promise<CliRun>,
  emptyDocument: Record<string, unknown>,
][] = [
  ["status", (cwd) => runCli(statusCommand, [], { cwd }), { packages: [] }],
  ["list", (cwd) => runCli(listCommand, [], { cwd }), { packages: [] }],
  ["list --history", (cwd) => runCli(listCommand, ["--history"], { cwd }), { history: {} }],
  [
    "update",
    (cwd) => runCli(updateCommand, [], { cwd }),
    { updated: 0, skipped: 0, missing: 0, failed: 0 },
  ],
  [
    "restore",
    (cwd) => runCli(restoreCommand, [], { cwd }),
    { restored: 0, failed: 0, failedPackages: [] },
  ],
  [
    "remove",
    (cwd) => runCli(removeCommand, ["test-lib"], { cwd }),
    { removedPackages: [], failedPackages: [] },
  ],
  [
    "remove --all",
    (cwd) => runCli(removeCommand, ["--all", "--yes"], { cwd }),
    { removedPackages: [], failedPackages: [] },
  ],
];

describe.each(BROKEN_STATE)("state.json with %s", (_label, content, message) => {
  it.each(COMMANDS)("makes knarr %s exit 1 and report no links", async (_name, run, emptyDocument) => {
    await linkLib(sb);
    await writeState(content);

    const result = await run(sb.consumer);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(result.json).toMatchObject(emptyDocument);
  });
});

describe("knarr remove with state.json it cannot read", () => {
  it("leaves the file and the injected package alone", async () => {
    await linkLib(sb);
    const corrupt = "{not json";
    await writeState(corrupt);

    const result = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(result.exitCode).toBe(1);
    expect(await readFile(statePath(), "utf-8")).toBe(corrupt);
    expect(await exists(join(sb.consumer, "node_modules", "test-lib"))).toBe(true);
  });
});

describe("state.json that cannot be opened", () => {
  it("exits 1 rather than treating the read failure as an empty project", async () => {
    await mkdir(statePath(), { recursive: true });

    const result = await runCli(statusCommand, [], { cwd: sb.consumer });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/state\.json could not be read\./);
    expect(result.json).toMatchObject({ packages: [] });
  });
});

describe("state.json a newer Knarr wrote", () => {
  it("tells you to upgrade Knarr rather than delete the file", async () => {
    await writeState(JSON.stringify({ version: "2", links: {} }));

    const result = await runCli(statusCommand, [], { cwd: sb.consumer, flags: [] });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("was written by a newer version of Knarr");
    expect(result.stdout).toContain("Upgrade Knarr to the version that wrote the file");
  });
});
