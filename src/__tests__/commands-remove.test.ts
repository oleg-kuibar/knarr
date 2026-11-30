import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import removeCommand from "../commands/remove.js";
import resetCommand from "../commands/reset.js";
import addCommand from "../commands/add.js";
import useCommand from "../commands/use.js";
import restoreCommand from "../commands/restore.js";
import { removeSinglePackage } from "../commands/remove.js";
import { backupExisting } from "../core/injector.js";
import { publish } from "../core/publisher.js";
import { exists } from "../utils/fs.js";
import { createSandbox, destroySandbox, linkLib, readJson, runCli, writeJson, type Sandbox } from "./helpers/cli.js";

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
const registry = () => readJson(join(sb.home, "consumers.json"));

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
});

describe("knarr remove", () => {
  it("requires a package name or --all", async () => {
    const run = await runCli(removeCommand, [], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("--all");
  });

  it("fails for a package that is not linked", async () => {
    const run = await runCli(removeCommand, ["nope"], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('"nope" is not linked');
  });

  it("skips a package that is not linked with --force", async () => {
    const run = await runCli(removeCommand, ["nope", "--force"], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toEqual({ removed: [], failed: [], elapsed: expect.any(Number) });
  });

  it("removes the injected copy, the link, and the push registration", async () => {
    await linkLib(sb);
    expect((await registry())["test-lib"]).toHaveLength(1);

    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(run.json).toMatchObject({ removed: ["test-lib"], failed: [] });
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
    expect(run.json.removed).toEqual(["test-lib"]);
    expect(await exists(installed())).toBe(false);
  });

  it("changes nothing under --dry-run", async () => {
    await linkLib(sb);
    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: ["--json", "--dry-run"] });
    expect(run.json).toMatchObject({ removed: ["test-lib"], dryRun: true });
    expect(run.json.mutations.length).toBeGreaterThan(0);
    expect(await exists(join(installed(), "dist", "index.js"))).toBe(true);
    expect((await readJson(statePath())).links["test-lib"]).toBeDefined();

    const human = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer, flags: ["--dry-run"] });
    expect(human.stdout).toContain("[dry-run]");
    expect(await exists(installed())).toBe(true);
  });

  it("reports nothing to remove with --all in an unlinked project", async () => {
    const run = await runCli(removeCommand, ["--all"], { cwd: sb.consumer });
    expect(run.json).toEqual({ removed: [], failed: [], elapsed: expect.any(Number) });
  });

  it("removes every linked package with --all --yes", async () => {
    await linkLib(sb);
    await linkSecondLib();

    const run = await runCli(removeCommand, ["--all", "--yes"], { cwd: sb.consumer });
    expect(run.json).toMatchObject({ removed: ["test-lib", "other-lib"], failed: [] });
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

  it("drops the Vite plugin when the last package is removed", async () => {
    const config = join(sb.consumer, "vite.config.ts");
    await writeFile(config, 'import { defineConfig } from "vite";\nexport default defineConfig({});\n');
    await linkLib(sb);
    await linkSecondLib();
    expect(await readFile(config, "utf-8")).toContain("knarr/vite");
    expect(installs).toContainEqual(expect.arrayContaining(["knarr"]));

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

  it("drops the Tailwind @source for the package", async () => {
    const css = join(sb.consumer, "app.css");
    await writeFile(css, '@import "tailwindcss";\n');
    await linkLib(sb);
    expect(await readFile(css, "utf-8")).toContain("test-lib");

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
    expect(await readFile(css, "utf-8")).not.toContain("test-lib");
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

  it("keeps the first backup when a retried link finds a partial copy", async () => {
    await installOriginal();
    expect(await backupExisting(sb.consumer, "test-lib", "npm")).toBe(true);
    await reinstallAs("0.0.0-partial");
    await linkLib(sb);

    await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(await installedVersion()).toBe("0.5.0");
  });

  it("restores the original again when a remove that failed after restoring is retried", async () => {
    await installOriginal();
    await linkLib(sb);
    const state = await readFile(statePath(), "utf-8");
    const link = (await readJson(statePath())).links["test-lib"];
    await writeFile(statePath(), "{ not json");

    await expect(removeSinglePackage(sb.consumer, "test-lib", link)).rejects.toThrow();
    await writeFile(statePath(), state);
    const run = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

    expect(run.json).toMatchObject({ removed: ["test-lib"], failed: [] });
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
