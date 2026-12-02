import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { platform } from "node:os";
import removeCommand from "../commands/remove.js";
import resetCommand from "../commands/reset.js";
import addCommand from "../commands/add.js";
import useCommand from "../commands/use.js";
import pushCommand from "../commands/push.js";
import restoreCommand from "../commands/restore.js";
import updateCommand from "../commands/update.js";
import { removeSinglePackage } from "../commands/remove.js";
import { backupExisting, inject } from "../core/injector.js";
import { publish } from "../core/publisher.js";
import { getStoreEntry } from "../core/store.js";
import { INJECTED_MARKER, exists } from "../utils/fs.js";
import { createSandbox, destroySandbox, linkLib, readJson, readRegistry, runCli, writeJson, writeLibrary, type CliRun, type Sandbox } from "./helpers/cli.js";
import { canCreateSymlinks } from "./helpers/symlinks.js";

const installs = vi.hoisted(() => [] as string[][]);

vi.mock("../utils/shell.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/shell.js")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    spawnCommand: (executable: string, args: readonly string[]) => {
      installs.push([executable, ...args]);
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", 0));
      return child;
    },
  };
});

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroySandbox(sb);
});

const installed = () => join(sb.consumer, "node_modules", "test-lib");
const statePath = () => join(sb.consumer, ".knarr", "state.json");
const registry = () => readRegistry(sb.home);

async function installOriginal(): Promise<void> {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
}

async function reinstallAs(version: string): Promise<void> {
  await rm(installed(), { recursive: true, force: true });
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version });
}

const installedVersion = async (): Promise<string> => (await readJson(join(installed(), "package.json"))).version;
const backupDir = () => join(sb.consumer, ".knarr", "backups", "test-lib");
const previousBackupDir = () => join(sb.consumer, ".knarr", "backups", ".previous-test-lib");
const backupVersion = async (): Promise<string> => (await readJson(join(backupDir(), "package.json"))).version;
const marker = () => join(installed(), INJECTED_MARKER);

async function storeEntry(version = "1.0.0") {
  const entry = await getStoreEntry("test-lib", version);
  if (!entry) throw new Error(`test-lib@${version} is not in the store`);
  return entry;
}

async function leavePartialInject(): Promise<void> {
  await writeFile(marker(), "injected\n");
  await mkdir(join(installed(), "dist"), { recursive: true });
  await writeFile(join(installed(), "dist", "index.js"), 'module.exports = "half-copied";');
}

async function makeLinkPreMarker(): Promise<void> {
  const state = await readJson(statePath());
  delete state.links["test-lib"].marked;
  await writeJson(statePath(), state);
  await rm(marker(), { force: true });
}

async function editLibrary(description: string): Promise<void> {
  const pkg = await readJson(join(sb.lib, "package.json"));
  await writeJson(join(sb.lib, "package.json"), { ...pkg, description });
}

async function linkSecondLib(): Promise<void> {
  const other = join(sb.lib, "other");
  await mkdir(join(other, "dist"), { recursive: true });
  await writeJson(join(other, "package.json"), { name: "other-lib", version: "2.0.0", main: "dist/index.js", files: ["dist"] });
  await writeFile(join(other, "dist", "index.js"), "module.exports = 2;");
  const run = await runCli(useCommand, [other, "--skip-build", "--yes"], { cwd: sb.consumer });
  expect(run.exitCode).toBeUndefined();
}

describe("knarr use and add", () => {
  it("use publishes a source path and links it", async () => {
    const run = await linkLib(sb);
    expect(run.json).toMatchObject({ package: "test-lib", version: "1.0.0" });
    expect(await readFile(join(installed(), "dist", "index.js"), "utf-8")).toBe('module.exports = "hello";');
    expect((await readJson(statePath())).links["test-lib"].sourcePath).toBe(sb.lib);
  });

  it("add links a package that is already in the store", async () => {
    await publish(sb.lib);
    const run = await runCli(addCommand, ["test-lib"], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toMatchObject({ package: "test-lib", version: "1.0.0" });
    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
  });

  it("keeps the installed package's nested node_modules", async () => {
    await installOriginal();
    const nested = join(installed(), "node_modules", "dep");
    await mkdir(nested, { recursive: true });
    await writeJson(join(nested, "package.json"), { name: "dep", version: "2.0.0" });

    await linkLib(sb);

    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
    expect((await readJson(join(nested, "package.json"))).version).toBe("2.0.0");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });
    expect((await readJson(join(nested, "package.json"))).version).toBe("2.0.0");
  });
});

describe("knarr remove", () => {
  it("requires a package name or --all", async () => {
    const run = await runCli(removeCommand, [], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("--all");
  });

  it("says there is nothing to remove for a package that is not linked", async () => {
    const run = await runCli(removeCommand, ["nope"], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(run.stdout).toContain("nothing to remove");
  });

  it("removes a linked package twice with the same result", async () => {
    await linkLib(sb);
    const first = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    const second = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(first.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(second.exitCode).toBeUndefined();
    expect(second.json).toMatchObject({ removedPackages: [], failedPackages: [] });
    expect(Object.keys(second.json)).toEqual(Object.keys(first.json));
  });

  it("reports nothing to remove for a package that is not linked", async () => {
    const run = await runCli(removeCommand, ["nope"], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toEqual({ removedPackages: [], failedPackages: [], elapsed: expect.any(Number) });
  });

  it("removes the injected copy, the link, and the push registration", async () => {
    await linkLib(sb);
    expect((await registry())["test-lib"]).toHaveLength(1);

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await exists(installed())).toBe(false);
    expect((await readJson(statePath())).links).toEqual({});
    expect((await registry())["test-lib"]).toBeUndefined();
  });

  it("restores the originally installed version from backup", async () => {
    await installOriginal();
    await linkLib(sb);
    expect((await readJson(join(installed(), "package.json"))).version).toBe("1.0.0");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });
    expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
    expect(await exists(join(installed(), "dist"))).toBe(false);
  });

  it("falls back to deleting the copy when the recorded backup is gone", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(join(sb.consumer, ".knarr", "backups"), { recursive: true, force: true });

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(run.json.removedPackages).toEqual(["test-lib"]);
    expect(await exists(installed())).toBe(false);
  });

  it("changes nothing under --dry-run", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: ["--json", "--dry-run"] });
    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], dryRun: true });
    expect(run.json.mutations.length).toBeGreaterThan(0);
    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
    expect((await readJson(statePath())).links["test-lib"]).toBeDefined();

    const human = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: ["--dry-run"] });
    expect(human.stdout).toContain("[dry-run]");
    expect(await exists(installed())).toBe(true);
  });

  it("reports nothing to remove with --all in an unlinked project", async () => {
    const run = await runCli(removeCommand, ["--all"], { cwd: sb.consumer });
    expect(run.json).toEqual({ removedPackages: [], failedPackages: [], elapsed: expect.any(Number) });
  });

  it("removes every linked package with --all --yes", async () => {
    await linkLib(sb);
    await linkSecondLib();

    const run = await runCli(removeCommand, ["--all", "--yes"], { cwd: sb.consumer });
    expect(run.json).toMatchObject({ removedPackages: ["test-lib", "other-lib"], failedPackages: [] });
    expect(await exists(installed())).toBe(false);
    expect(await exists(join(sb.consumer, "node_modules", "other-lib"))).toBe(false);
    expect((await readJson(statePath())).links).toEqual({});
  });

  it("previews --all under --dry-run without removing anything", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["--all", "-y"], { cwd: sb.consumer, flags: ["--dry-run"] });
    expect(run.stdout).toContain("[dry-run]");
    expect(await exists(installed())).toBe(true);
  });

  it("exits 1 without a terminal to confirm --all", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["--all"], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("--yes");
    expect(await exists(installed())).toBe(true);
  });

  it("keeps everything when the user declines --all", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["--all"], { cwd: sb.consumer, flags: [], answers: [false] });
    expect(run.exitCode).toBeUndefined();
    expect(run.stdout).toContain("Cancelled");
    expect(await exists(installed())).toBe(true);
  });

  it("removes packages after the user confirms --all", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["--all"], { cwd: sb.consumer, flags: [], answers: [true] });
    expect(run.stdout).toContain("Removed 1 Knarr link(s)");
    expect(await exists(installed())).toBe(false);
  });

  it.each(["vite.config.ts", "vitest.config.ts"])("drops the Vite plugin from %s when the last package is removed", async (file) => {
    const config = join(sb.consumer, file);
    await writeFile(config, 'import { defineConfig } from "vite";\nexport default defineConfig({});\n');
    await linkLib(sb);
    await linkSecondLib();
    expect(await readFile(config, "utf-8")).toContain("knarr/vite");
    expect(installs).toContainEqual(expect.arrayContaining(["knarr@0.0.0-dev"]));

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(await readFile(config, "utf-8")).toContain("knarr/vite");

    await runCli(removeCommand, ["other-lib"], { cwd: sb.consumer });
    expect(await readFile(config, "utf-8")).not.toContain("knarr");
  });

  it("drops the package from Next.js transpilePackages", async () => {
    const config = join(sb.consumer, "next.config.js");
    await writeFile(config, "module.exports = {\n  reactStrictMode: true,\n};\n");
    await linkLib(sb);
    expect(await readFile(config, "utf-8")).toContain("test-lib");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(await readFile(config, "utf-8")).not.toContain("test-lib");
  });

  it("keeps transpilePackages and @source entries the user wrote", async () => {
    const config = join(sb.consumer, "next.config.js");
    const css = join(sb.consumer, "app.css");
    await writeFile(config, "module.exports = {\n  transpilePackages: ['test-lib'],\n};\n");
    await writeFile(css, '@import "tailwindcss";\n@source "node_modules/test-lib";\n');
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(config, "utf-8")).toContain("transpilePackages: ['test-lib']");
    expect(await readFile(css, "utf-8")).toContain('@source "node_modules/test-lib";');
  });

  it("still leaves the entries alone when a link made before configEdits is re-linked", async () => {
    const config = join(sb.consumer, "next.config.js");
    const css = join(sb.consumer, "app.css");
    await writeFile(config, "module.exports = {\n  transpilePackages: ['test-lib'],\n};\n");
    await writeFile(css, '@import "tailwindcss";\n@source "node_modules/test-lib";\n');
    await linkLib(sb);
    const state = await readJson(statePath());
    delete state.links["test-lib"].configEdits;
    await writeJson(statePath(), state);

    await linkLib(sb);

    expect((await readJson(statePath())).links["test-lib"].configEdits).toBeUndefined();

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(config, "utf-8")).toContain("transpilePackages: ['test-lib']");
    expect(await readFile(css, "utf-8")).toContain('@source "node_modules/test-lib";');
  });

  it("records which consumer-config entries it added", async () => {
    await writeFile(join(sb.consumer, "next.config.js"), "module.exports = {};\n");
    await writeFile(join(sb.consumer, "app.css"), '@import "tailwindcss";\n');

    await linkLib(sb);

    const state = await readJson(statePath());
    expect(state.links["test-lib"].configEdits).toEqual(["transpilePackages", "tailwindSource"]);
  });

  it("drops the Tailwind @source for the package", async () => {
    const css = join(sb.consumer, "app.css");
    await writeFile(css, '@import "tailwindcss";\n');
    await linkLib(sb);
    expect(await readFile(css, "utf-8")).toContain("test-lib");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(await readFile(css, "utf-8")).not.toContain("test-lib");
  });
});

describe("a backup that an older Knarr made from a link inside node_modules", () => {
  const stored = () => join(sb.consumer, "node_modules", ".store", "test-lib@0.5.0-hash", "node_modules", "test-lib");

  async function linkTo(target: string, path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
    await symlink(target, path, platform() === "win32" ? "junction" : "dir");
  }

  async function linkedByOlderKnarr(): Promise<void> {
    await mkdir(stored(), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.5.0" });
    await linkTo(stored(), installed());
    await linkLib(sb);
    await linkTo(stored(), backupDir());
  }

  const removeLib = () => runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });

  it("leaves the linked copy, says so, and drops the backup", async () => {
    await linkedByOlderKnarr();

    const run = await removeLib();

    expect(run.exitCode).toBeUndefined();
    expect(run.stderr).toContain("left it in place");
    expect(run.stdout).not.toContain("Restored");
    expect((await lstat(stored())).isDirectory()).toBe(true);
    expect((await lstat(installed())).isSymbolicLink()).toBe(true);
    expect(await exists(backupDir())).toBe(false);
  });

  it("keeps a package reinstalled over a link made before markers", async () => {
    await linkedByOlderKnarr();
    await makeLinkPreMarker();
    await rm(join(stored(), "dist"), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.5.0" });

    await removeLib();

    expect(await installedVersion()).toBe("0.5.0");
    expect((await lstat(stored())).isDirectory()).toBe(true);
  });

  it("does not write the link over the package the install moved to", async () => {
    await linkedByOlderKnarr();
    await makeLinkPreMarker();
    const moved = join(sb.consumer, "node_modules", ".store", "test-lib@0.6.0-hash", "node_modules", "test-lib");
    await mkdir(moved, { recursive: true });
    await writeJson(join(moved, "package.json"), { name: "test-lib", version: "0.6.0" });
    await linkTo(moved, installed());
    await rm(stored(), { recursive: true });

    await removeLib();

    expect(await installedVersion()).toBe("0.6.0");
    expect((await lstat(moved)).isDirectory()).toBe(true);
  });

  it("keeps a link to a source directory outside the project", async () => {
    const source = join(dirname(sb.consumer), "workspace-source");
    await mkdir(source, { recursive: true });
    await writeJson(join(source, "package.json"), { name: "test-lib", version: "0.5.0" });
    await linkTo(source, installed());
    await linkLib(sb);
    await makeLinkPreMarker();
    await linkTo(source, installed());

    await removeLib();

    expect(await installedVersion()).toBe("0.5.0");
    expect((await lstat(installed())).isSymbolicLink()).toBe(true);
    expect(await exists(join(source, "package.json"))).toBe(true);
  });

  it("drops the backup of an unrecorded link, so a later reset succeeds", async () => {
    await linkedByOlderKnarr();
    const state = await readJson(statePath());
    await writeJson(statePath(), { ...state, links: {} });

    const first = await removeLib();
    expect(first.stderr).toContain("left it in place");
    expect(await exists(backupDir())).toBe(false);
  });

  it("resets an unrecorded link and its registry entry in one run", async () => {
    await linkedByOlderKnarr();
    const state = await readJson(statePath());
    await writeJson(statePath(), { ...state, links: {} });

    const reset = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer, flags: [] });

    expect(reset.exitCode).toBeUndefined();
    expect(reset.stderr).toContain("left it in place");
    expect((await registry())["test-lib"]).toBeUndefined();
    expect((await lstat(stored())).isDirectory()).toBe(true);
  });

  it("keeps a package first installed after a link made before markers", async () => {
    await linkLib(sb);
    await makeLinkPreMarker();
    await mkdir(stored(), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.6.0" });
    await linkTo(stored(), installed());

    await removeLib();

    expect(await installedVersion()).toBe("0.6.0");
    expect((await lstat(stored())).isDirectory()).toBe(true);
  });

  it("does not write an old backup into the directory behind a newer link", async () => {
    await installOriginal();
    await linkLib(sb);
    await makeLinkPreMarker();
    await mkdir(stored(), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.6.0" });
    await linkTo(stored(), installed());

    await removeLib();

    expect((await readJson(join(stored(), "package.json"))).version).toBe("0.6.0");
  });

  it("resets when the link now leads to another package", async () => {
    await linkLib(sb);
    const foreign = join(sb.consumer, "node_modules", ".store", "other");
    await mkdir(foreign, { recursive: true });
    await writeJson(join(foreign, "package.json"), { name: "other", version: "2.0.0" });
    await linkTo(foreign, installed());

    const reset = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer, flags: [] });

    expect(reset.exitCode).toBeUndefined();
    expect((await readJson(join(foreign, "package.json"))).name).toBe("other");
  });
});

describe("an npm linked workspace whose member links to the same installed copy", () => {
  const stored = () => join(sb.consumer, "node_modules", ".store", "test-lib@0.5.0-hash", "node_modules", "test-lib");
  const member = () => join(sb.consumer, "packages", "app");
  const memberInstalled = () => join(member(), "node_modules", "test-lib");
  const storedVersion = async () => (await readJson(join(stored(), "package.json"))).version;
  const linkType = platform() === "win32" ? "junction" : "dir";

  beforeEach(async () => {
    await mkdir(stored(), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.5.0" });
    await mkdir(join(member(), "node_modules"), { recursive: true });
    await writeJson(join(member(), "package.json"), { name: "app", version: "1.0.0", dependencies: { "test-lib": "^0.5.0" } });
    await writeJson(join(member(), "package-lock.json"), { lockfileVersion: 3 });
    await symlink(stored(), installed(), linkType);
    await symlink(stored(), memberInstalled(), linkType);
    await linkLib(sb);
    const use = await runCli(useCommand, [sb.lib, "--skip-build", "--yes"], { cwd: member() });
    expect(use.exitCode).toBeUndefined();
  });

  it("gives both their links back and the store its original", async () => {
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    await runCli(removeCommand, ["test-lib"], { cwd: member() });

    expect(await storedVersion()).toBe("0.5.0");
    expect((await lstat(installed())).isSymbolicLink()).toBe(true);
    expect((await lstat(memberInstalled())).isSymbolicLink()).toBe(true);
    expect(await realpath(memberInstalled())).toBe(await realpath(stored()));
  });

  it("backs up the reinstalled files for both when the member restores first", async () => {
    await rm(stored(), { recursive: true });
    await mkdir(stored(), { recursive: true });
    await writeJson(join(stored(), "package.json"), { name: "test-lib", version: "0.6.0" });
    await rm(memberInstalled(), { recursive: true });
    await symlink(stored(), memberInstalled(), linkType);

    await runCli(restoreCommand, [], { cwd: member() });
    expect((await lstat(backupDir())).isDirectory()).toBe(true);
    expect(await backupVersion()).toBe("0.6.0");

    await runCli(restoreCommand, [], { cwd: sb.consumer });
    expect(await storedVersion()).toBe("1.0.0");
    expect((await lstat(backupDir())).isDirectory()).toBe(true);
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(await storedVersion()).toBe("0.6.0");
  });

  it("restores the store when an install has linked the member again", async () => {
    await rm(memberInstalled(), { recursive: true });
    await symlink(stored(), memberInstalled(), linkType);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await storedVersion()).toBe("0.5.0");
  });
});

describe("backup lifecycle", () => {
  it("restores the version a later install brought in, not the one from link time", async () => {
    await installOriginal();
    await linkLib(sb);
    await reinstallAs("0.6.0");
    const restore = await runCli(restoreCommand, [], { cwd: sb.consumer });
    expect(restore.exitCode).toBeUndefined();
    expect(await installedVersion()).toBe("1.0.0");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.6.0");
  });

  it("keeps the first backup when a retried link finds a partial inject", async () => {
    await installOriginal();
    await publish(sb.lib);
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await leavePartialInject();
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(join(installed(), "dist"))).toBe(false);
    expect(await exists(marker())).toBe(false);
  });

  it("keeps the original backup when a publish without a push leaves an older Knarr copy", async () => {
    await installOriginal();
    await linkLib(sb);
    await editLibrary("published but not pushed");
    await publish(sb.lib);

    const restore = await runCli(restoreCommand, [], { cwd: sb.consumer });
    expect(restore.exitCode).toBeUndefined();
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
  });

  it("keeps a registry install that ships the same bytes Knarr published", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });
    await cp((await storeEntry()).packageDir, installed(), { recursive: true });

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await installedVersion()).toBe("1.0.0");
    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
    expect(await exists(backupDir())).toBe(false);
  });

  it("keeps the marker through a push and out of the backup", async () => {
    await installOriginal();
    await linkLib(sb);
    expect(await exists(marker())).toBe(true);

    const push = await runCli(pushCommand, [], { cwd: sb.lib });

    expect(push.exitCode).toBeUndefined();
    expect(await exists(marker())).toBe(true);
    expect(await exists(join(backupDir(), INJECTED_MARKER))).toBe(false);
  });

  it("keeps a package reinstalled since the link and drops the stale backup", async () => {
    await installOriginal();
    await linkLib(sb);
    await reinstallAs("0.6.0");

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await installedVersion()).toBe("0.6.0");
    expect(await exists(backupDir())).toBe(false);
  });

  it("replaces an orphan backup from an abandoned link with what is installed now", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await reinstallAs("0.7.0");
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.7.0");
  });

  it("restores the original when node_modules was wiped after the link", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(marker())).toBe(false);
    expect(await exists(backupDir())).toBe(false);
  });

  it("drops an orphan backup when nothing is installed to replace it", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await rm(installed(), { recursive: true, force: true });

    await linkLib(sb);
    expect(await exists(backupDir())).toBe(false);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await exists(installed())).toBe(false);
  });

  it("keeps the original backup when a re-link publishes a new version over a partial inject", async () => {
    await installOriginal();
    await publish(sb.lib);
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await leavePartialInject();
    const pkg = await readJson(join(sb.lib, "package.json"));
    await writeJson(join(sb.lib, "package.json"), { ...pkg, version: "1.0.1" });
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(join(installed(), "dist"))).toBe(false);
  });

  it("keeps the original backup when a push follows a link made before the marker", async () => {
    await installOriginal();
    await linkLib(sb);
    await makeLinkPreMarker();
    await editLibrary("changed since the link");

    const push = await runCli(pushCommand, [], { cwd: sb.lib });
    expect(push.exitCode).toBeUndefined();
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(join(installed(), "dist"))).toBe(false);
  });

  it("keeps the original backup when a push follows an inject the state file never recorded", async () => {
    await installOriginal();
    await linkLib(sb);
    await editLibrary("injected but not recorded");
    await publish(sb.lib);
    await inject(await storeEntry(), sb.consumer, "npm");
    await editLibrary("published after the interrupted push");

    const push = await runCli(pushCommand, [], { cwd: sb.lib });
    expect(push.exitCode).toBeUndefined();
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(join(installed(), "dist"))).toBe(false);
  });

  it("backs up a reinstall before a push overwrites it", async () => {
    await installOriginal();
    await linkLib(sb);
    await reinstallAs("0.6.0");

    const push = await runCli(pushCommand, [], { cwd: sb.lib });
    expect(push.exitCode).toBeUndefined();
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.6.0");
  });

  it("puts back a backup an interrupted replacement left aside", async () => {
    await installOriginal();
    await linkLib(sb);
    await rename(backupDir(), previousBackupDir());

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(previousBackupDir())).toBe(false);
  });

  it("replaces the backup when an interrupted run left both the backup and its predecessor", async () => {
    await installOriginal();
    await linkLib(sb);
    await cp(backupDir(), previousBackupDir(), { recursive: true });
    await reinstallAs("0.6.0");

    const restore = await runCli(restoreCommand, [], { cwd: sb.consumer });

    expect(restore.json).toMatchObject({ restored: 1, failed: 0 });
    expect(await backupVersion()).toBe("0.6.0");
    expect(await exists(previousBackupDir())).toBe(false);
  });

  it("leaves no scratch directory behind after refreshing a backup", async () => {
    await installOriginal();
    await linkLib(sb);
    await reinstallAs("0.6.0");

    await runCli(restoreCommand, [], { cwd: sb.consumer });

    expect(await readdir(join(sb.consumer, ".knarr"))).not.toContain("backup-staging");
    expect(await readdir(join(sb.consumer, ".knarr", "backups"))).toEqual(["test-lib"]);
    expect(await backupVersion()).toBe("0.6.0");
  });

  it("keeps the backup when a restore stopped after creating the package directory", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });
    await mkdir(installed());

    await runCli(restoreCommand, [], { cwd: sb.consumer });
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
  });

  it("keeps the backup when a link stopped after creating the package directory", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await rm(installed(), { recursive: true, force: true });
    await mkdir(installed());
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
  });

  it("backs up a package that has no package.json", async () => {
    await mkdir(installed(), { recursive: true });
    await writeFile(join(installed(), "index.js"), "handmade");
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(join(installed(), "index.js"), "utf-8")).toBe("handmade");
  });

  it("puts the original back when remove follows a link that stopped before it was recorded", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await leavePartialInject();

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(marker())).toBe(false);
    expect(await exists(backupDir())).toBe(false);
  });

  it("deletes the copy of a link that stopped before it was recorded when nothing was installed", async () => {
    await mkdir(installed(), { recursive: true });
    await leavePartialInject();

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"] });
    expect(await exists(installed())).toBe(false);
  });

  it("leaves an unrecorded copy alone when the consumers registry cannot be read", async () => {
    await mkdir(installed(), { recursive: true });
    await leavePartialInject();
    await writeFile(join(sb.home, "consumers.json"), "{ not json");

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.json).toMatchObject({ removedPackages: [] });
    expect(await exists(marker())).toBe(true);
  });

  it("writes the restore script of this version when a push marks a link made before the marker", async () => {
    await linkLib(sb);
    await makeLinkPreMarker();
    const script = join(sb.consumer, ".knarr", "restore.cjs");
    const current = await readFile(script, "utf-8");
    await writeFile(script, "old CLI");
    await editLibrary("changed since the link");

    await runCli(pushCommand, [], { cwd: sb.lib });

    expect(await readFile(script, "utf-8")).toBe(current);
  });

  it("writes the restore script of this version when an update marks a link made before the marker", async () => {
    await linkLib(sb);
    await makeLinkPreMarker();
    const script = join(sb.consumer, ".knarr", "restore.cjs");
    const current = await readFile(script, "utf-8");
    await writeFile(script, "old CLI");
    await editLibrary("changed since the link");
    await publish(sb.lib);

    await runCli(updateCommand, [], { cwd: sb.consumer });

    expect(await readFile(script, "utf-8")).toBe(current);
  });

  const relinks: [string, () => Promise<CliRun>][] = [
    ["restore", () => runCli(restoreCommand, [], { cwd: sb.consumer })],
    ["update", () => runCli(updateCommand, [], { cwd: sb.consumer })],
  ];

  async function linkStaleCopy(): Promise<void> {
    await linkLib(sb);
    await editLibrary("changed since the link");
    await publish(sb.lib);
  }

  it.each(relinks)("%s registers a project the registry lost", async (_name, run) => {
    await linkStaleCopy();
    await rm(join(sb.home, "consumers.json"));

    await run();

    expect((await registry())["test-lib"]).toHaveLength(1);
  });

  it.each(relinks)("%s succeeds while another process holds the registry lock", async (_name, run) => {
    await linkStaleCopy();
    await mkdir(join(sb.home, "consumers.json.lk"));

    const { json, exitCode, stderr } = await run();

    expect(json, stderr).toMatchObject({ failed: 0 });
    expect(exitCode).toBeUndefined();
    expect((await readJson(join(installed(), "package.json"))).description).toBe("changed since the link");
  });

  it.each(relinks)("%s warns when it cannot register a project the registry lost", async (_name, run) => {
    await linkStaleCopy();
    await rm(join(sb.home, "consumers.json"));
    await mkdir(join(sb.home, "consumers.json.lk"));

    const { json, stderr } = await run();

    expect(json).toMatchObject({ failed: 0 });
    expect(stderr).toContain("Could not register this project for pushes of test-lib");
  });

  it.each(relinks)("%s registers nothing when the package is gone from the store", async (_name, run) => {
    await linkLib(sb);
    await rm(join(sb.home, "consumers.json"));
    await rm(join(sb.home, "store"), { recursive: true });

    await run();

    expect(await exists(join(sb.home, "consumers.json"))).toBe(false);
  });

  it("restore keeps files put in the package directory without a package.json", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true });
    await mkdir(installed());
    await writeFile(join(installed(), "index.js"), "handmade");

    await runCli(restoreCommand, [], { cwd: sb.consumer });
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(join(installed(), "index.js"), "utf-8")).toBe("handmade");
  });

  it("add keeps files in the package directory over an older backup", async () => {
    await mkdir(backupDir(), { recursive: true });
    await writeJson(join(backupDir(), "package.json"), { name: "test-lib", version: "0.1.0" });
    await mkdir(installed(), { recursive: true });
    await writeFile(join(installed(), "index.js"), "handmade");

    await linkLib(sb);
    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(join(installed(), "index.js"), "utf-8")).toBe("handmade");
  });

  it("leaves a package installed through a link alone when Knarr never linked it", async () => {
    await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
    await symlink(sb.lib, installed(), "junction");

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.exitCode, run.stderr).toBeUndefined();
    expect(run.json).toMatchObject({ removedPackages: [], failedPackages: [] });
    expect(await exists(join(sb.lib, "dist", "index.js"))).toBe(true);
  });

  it("has nothing to remove in a Plug'n'Play project", async () => {
    await writeFile(join(sb.consumer, "yarn.lock"), "");
    await writeFile(join(sb.consumer, ".yarnrc.yml"), "nodeLinker: pnp\n");

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.exitCode, run.stderr).toBeUndefined();
    expect(run.json).toMatchObject({ removedPackages: [], failedPackages: [] });
  });

  describe("after a link stopped once it had detached the original link", () => {
    const original = () => join(sb.lib, "original");

    beforeEach(async () => {
      await mkdir(original());
      await writeJson(join(original(), "package.json"), { name: "test-lib", version: "0.5.0" });
      await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
      await symlink(original(), installed(), "junction");
      expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
      await rm(installed(), { recursive: true });
    });

    it.each([
      ["nothing", async () => undefined],
      ["an empty directory", () => mkdir(installed())],
    ])("remove brings the link back in place of %s", async (_name, leave) => {
      await leave();

      const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

      expect(run.json, run.stderr).toMatchObject({ removedPackages: ["test-lib"] });
      expect(await realpath(installed())).toBe(await realpath(original()));
    });

    it("the next link keeps the backup", async () => {
      await linkLib(sb);
      await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

      expect(await realpath(installed())).toBe(await realpath(original()));
    });
  });

  it.each([
    ["remove --all", () => runCli(removeCommand, ["--all", "--yes"], { cwd: sb.consumer })],
    ["reset", () => runCli(resetCommand, ["--yes"], { cwd: sb.consumer })],
  ])("%s puts the original back after a link that stopped before it was recorded", async (_name, run) => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await leavePartialInject();

    const { exitCode, stderr } = await run();

    expect(exitCode, stderr).toBeUndefined();
    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(marker())).toBe(false);
  });

  it("reset keeps the backup of an interrupted link it cannot clean up", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await leavePartialInject();
    await writeFile(join(sb.home, "consumers.json"), "{ not json");

    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(await backupVersion()).toBe("0.5.0");
  });

  it("puts the original back over directories that hold no files", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true });
    await mkdir(join(installed(), "dist", "nested"), { recursive: true });

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
  });

  it("puts back an original that was a link to an empty directory", async () => {
    const original = join(sb.lib, "empty-original");
    await mkdir(original);
    await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
    await symlink(original, installed(), "junction");
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await realpath(installed())).toBe(await realpath(original));
  });

  it("links over a dangling link", async () => {
    const gone = join(sb.lib, "gone");
    await mkdir(gone);
    await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
    await symlink(gone, installed(), "junction");
    await rm(gone, { recursive: true });

    await linkLib(sb);

    expect((await lstat(installed())).isSymbolicLink()).toBe(false);
    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
    expect(await exists(gone)).toBe(false);
  });

  it("puts back an original link whose target was deleted after the link", async () => {
    const gone = join(sb.lib, "gone");
    await mkdir(gone);
    await writeJson(join(gone, "package.json"), { name: "test-lib", version: "0.5.0" });
    await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
    await symlink(gone, installed(), "junction");
    await linkLib(sb);
    await rm(gone, { recursive: true });

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect((await lstat(installed())).isSymbolicLink()).toBe(true);
    await mkdir(gone);
    expect(await realpath(installed())).toBe(await realpath(gone));
  });

  it("keeps a file of yours that is in the package's place", async () => {
    await linkLib(sb);
    await rm(installed(), { recursive: true });
    await writeFile(installed(), "mine");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await readFile(installed(), "utf-8")).toBe("mine");
  });

  it("keeps the backup too when a file of yours is in the package's place", async () => {
    await installOriginal();
    await linkLib(sb);
    await rm(installed(), { recursive: true });
    await writeFile(installed(), "mine");

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(await readFile(installed(), "utf-8")).toBe("mine");
    expect(await exists(backupDir())).toBe(true);
  });

  it("add refuses to replace a file that is in the package's place", async () => {
    await publish(sb.lib);
    await mkdir(join(sb.consumer, "node_modules"), { recursive: true });
    await writeFile(installed(), "mine");

    const run = await runCli(addCommand, ["test-lib", "--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(`${run.stdout}\n${run.stderr}`).toContain("is a file");
    expect(await readFile(installed(), "utf-8")).toBe("mine");
  });

  it("previews the restore of a backup that a stopped replacement left aside", async () => {
    await installOriginal();
    await linkLib(sb);
    await rename(backupDir(), previousBackupDir());

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: ["--json", "--dry-run"] });

    expect(run.json.mutations).toContainEqual({
      type: "copy",
      path: expect.stringContaining(".previous-test-lib"),
      dest: expect.stringContaining(join("node_modules", "test-lib")),
    });
    expect(await exists(previousBackupDir())).toBe(true);
  });

  it.skipIf(platform() === "win32" || process.getuid?.() === 0)(
    "still knows its copy after a delete that stopped partway",
    async () => {
      await linkLib(sb);
      const locked = join(installed(), "dist");
      await chmod(locked, 0o555);

      const failed = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
      expect(failed.exitCode).toBe(1);
      expect(await exists(marker())).toBe(true);

      await chmod(locked, 0o755);
      await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
      expect(await exists(installed())).toBe(false);
    }
  );

  describe("in a pnpm project that also has the package as a transitive dependency", () => {
    const transitive = () =>
      join(sb.consumer, "node_modules", ".pnpm", "test-lib@0.9.0", "node_modules", "test-lib");

    beforeEach(async () => {
      const pkg = await readJson(join(sb.consumer, "package.json"));
      await writeJson(join(sb.consumer, "package.json"), { ...pkg, dependencies: { "test-lib": "^1.0.0" } });
      await writeFile(join(sb.consumer, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await mkdir(transitive(), { recursive: true });
      await writeJson(join(transitive(), "package.json"), { name: "test-lib", version: "0.9.0" });
      await writeFile(join(transitive(), "index.js"), "transitive");
      await mkdir(installed(), { recursive: true });
      await writeFile(join(installed(), "index.js"), "handmade");
    });

    const expectUntouched = async () => {
      expect(await readFile(join(installed(), "index.js"), "utf-8")).toBe("handmade");
      expect(await readdir(transitive())).toEqual(["index.js", "package.json"]);
      expect(await readFile(join(transitive(), "index.js"), "utf-8")).toBe("transitive");
    };

    it("remove gives back the package directory and leaves the transitive copy alone", async () => {
      await linkLib(sb);
      expect(await exists(marker())).toBe(true);

      await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

      await expectUntouched();
    });

    it("so does remove after a link that stopped before it was recorded", async () => {
      await linkLib(sb);
      await writeJson(statePath(), { ...(await readJson(statePath())), links: {} });

      await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

      await expectUntouched();
    });
  });

  it("says that an interrupted link's config edits stay", async () => {
    await writeFile(join(sb.consumer, "app.css"), '@import "tailwindcss";\n');
    await mkdir(installed(), { recursive: true });
    await leavePartialInject();

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });

    expect(`${run.stdout}\n${run.stderr}`).toContain("transpilePackages or @source entry for test-lib was left in place");
  });

  it("restores the original again when a remove that failed after restoring is retried", async () => {
    await installOriginal();
    await linkLib(sb);
    const state = await readFile(statePath(), "utf-8");
    await writeFile(statePath(), "{ not json");

    await expect(removeSinglePackage(sb.consumer, "test-lib")).rejects.toThrow();
    await writeFile(statePath(), state);
    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(await installedVersion()).toBe("0.5.0");
    expect(await exists(join(sb.consumer, ".knarr", "backups", "test-lib"))).toBe(false);
  });
});

describe("knarr reset", () => {
  it("reports when the project has no Knarr setup", async () => {
    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer });
    expect(run.json).toEqual({ reset: false, removed: 0, elapsed: expect.any(Number) });
  });

  it("restores packages, deletes .knarr/, and removes the postinstall hook", async () => {
    await installOriginal();
    await linkLib(sb);
    expect((await readJson(join(sb.consumer, "package.json"))).scripts?.postinstall).toContain(".knarr/restore.cjs");

    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer });
    expect(run.json).toMatchObject({ reset: true, removed: 1 });
    expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
    expect((await readJson(join(sb.consumer, "package.json"))).scripts?.postinstall).toBeUndefined();
    expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
    expect((await registry())["test-lib"]).toBeUndefined();
  });

  it("tears down a project that has .knarr/ but no links or package.json", async () => {
    await mkdir(join(sb.consumer, ".knarr"), { recursive: true });
    await rm(join(sb.consumer, "package.json"));
    const run = await runCli(resetCommand, ["-y"], { cwd: sb.consumer, flags: [] });
    expect(run.stdout).toContain("Reset complete: 0 package(s) restored");
    expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
  });

  it("changes nothing under --dry-run", async () => {
    await linkLib(sb);
    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer, flags: ["--json", "--dry-run"] });
    expect(run.json).toMatchObject({ reset: true, dryRun: true });
    expect(await exists(statePath())).toBe(true);
    expect(await exists(installed())).toBe(true);

    const human = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer, flags: ["--dry-run"] });
    expect(human.stdout).toContain("[dry-run]");
    expect(await exists(statePath())).toBe(true);
  });

  it("exits 1 without a terminal to confirm", async () => {
    await linkLib(sb);
    const run = await runCli(resetCommand, [], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("--yes");
    expect(await exists(statePath())).toBe(true);
  });

  it("keeps .knarr/ and exits 1 when a package can't be removed", async () => {
    await installOriginal();
    await linkLib(sb);
    await writeFile(join(sb.consumer, ".yarnrc.yml"), "nodeLinker: pnp\n");
    const state = await readJson(statePath());
    state.links["test-lib"].packageManager = "yarn";
    await writeJson(statePath(), state);

    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.json).toMatchObject({ reset: false, removed: 0 });
    expect(await exists(join(sb.consumer, ".knarr", "backups", "test-lib", "package.json"))).toBe(true);
    expect((await readJson(join(sb.consumer, "package.json"))).scripts?.postinstall).toContain(".knarr/restore.cjs");
  });

  it("refuses to reset when state.json is corrupt and keeps the backups", async () => {
    await installOriginal();
    await linkLib(sb);
    await writeFile(statePath(), "{ not json");

    const run = await runCli(resetCommand, ["--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.json).toMatchObject({ reset: false, removed: 0 });
    expect(await exists(join(sb.consumer, ".knarr", "backups", "test-lib", "package.json"))).toBe(true);
    expect(await installedVersion()).toBe("1.0.0");
  });

  it("keeps everything when the user declines", async () => {
    await linkLib(sb);
    const run = await runCli(resetCommand, [], { cwd: sb.consumer, flags: [], answers: [false] });
    expect(run.prompts[0]).toContain("remove 1 linked package(s)");
    expect(run.stdout).toContain("Cancelled");
    expect(await exists(statePath())).toBe(true);
    expect(await exists(installed())).toBe(true);
  });
});

describe("bin shim ownership", () => {
  const binDir = () => join(sb.consumer, "node_modules", ".bin");
  const shimBody = (name: string) => readFile(join(binDir(), name), "utf-8");

  async function installVite(): Promise<void> {
    await mkdir(join(sb.consumer, "node_modules", "vite", "bin"), { recursive: true });
    await writeFile(
      join(sb.consumer, "node_modules", "vite", "bin", "vite.js"),
      '#!/usr/bin/env node\nconsole.log("real vite");\n'
    );
    await mkdir(binDir(), { recursive: true });
  }

  async function writeViteWrapperShims(): Promise<void> {
    await installVite();
    await writeFile(
      join(binDir(), "vite"),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../vite/bin/vite.js" "$@"\n'
    );
    if (platform() === "win32") {
      await writeFile(
        join(binDir(), "vite.cmd"),
        '@ECHO off\r\nnode "%~dp0\\..\\vite\\bin\\vite.js" %*\r\n'
      );
      await writeFile(
        join(binDir(), "vite.ps1"),
        '#!/usr/bin/env pwsh\n& node "$PSScriptRoot/../vite/bin/vite.js" $args\n'
      );
    }
  }

  async function linkLibDeclaring(binName: string): Promise<CliRun> {
    await writeLibrary(sb.lib, { content: "hello", extra: { bin: { [binName]: "dist/index.js" } } });
    return linkLib(sb);
  }

  it("leaves another package's wrapper shim in place on add and on remove", async () => {
    await writeViteWrapperShims();

    const add = await linkLibDeclaring("vite");

    expect(await shimBody("vite")).toContain("../vite/bin/vite.js");
    expect(await shimBody("vite")).not.toContain("test-lib");
    expect(add.stderr).toContain('"vite"');

    const remove = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(remove.exitCode).toBeUndefined();

    expect(await shimBody("vite")).toContain("../vite/bin/vite.js");
    if (platform() === "win32") {
      expect(await shimBody("vite.cmd")).toContain("\\vite\\bin\\vite.js");
      expect(await shimBody("vite.ps1")).toContain("../vite/bin/vite.js");
    }
  });

  it.skipIf(!canCreateSymlinks)(
    "leaves another package's symlinked shim in place on add and on remove",
    async () => {
      await installVite();
      await symlink(join("..", "vite", "bin", "vite.js"), join(binDir(), "vite"), "file");

      await linkLibDeclaring("vite");
      const remove = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
      expect(remove.exitCode).toBeUndefined();

      expect(await shimBody("vite")).toContain("real vite");
    }
  );

  it("creates and removes a shim the linked package owns", async () => {
    await linkLibDeclaring("test-cli");

    expect(await exists(join(binDir(), "test-cli"))).toBe(true);
    if (platform() === "win32") {
      expect(await exists(join(binDir(), "test-cli.cmd"))).toBe(true);
    }

    const remove = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(remove.exitCode).toBeUndefined();

    expect(await exists(join(binDir(), "test-cli"))).toBe(false);
    if (platform() === "win32") {
      expect(await exists(join(binDir(), "test-cli.cmd"))).toBe(false);
      expect(await exists(join(binDir(), "test-cli.ps1"))).toBe(false);
    }
  });
});
