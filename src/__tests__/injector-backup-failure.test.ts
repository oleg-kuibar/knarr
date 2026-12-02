import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyFile, lstat, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { copyBackupIntoPlace } from "../core/injector.js";
import { publish } from "../core/publisher.js";
import { getStoreEntry } from "../core/store.js";
import { createSandbox, destroySandbox, linkLib, readJson, runCli, writeJson, type Sandbox } from "./helpers/cli.js";
import restoreCommand from "../commands/restore.js";
import removeCommand from "../commands/remove.js";

const stagingMove = vi.hoisted(() => ({ armed: false, failed: false }));
const restoreCopy = vi.hoisted(() => ({ armed: false, failed: false, markedWhileCopying: false }));
const bins = vi.hoisted(() => ({ failOnce: false }));
const lockedInstall = vi.hoisted(() => ({ armed: false, failed: false }));

vi.mock("../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/fs.js")>();
  return {
    ...actual,
    moveDir: async (src: string, dest: string) => {
      if (stagingMove.armed && !stagingMove.failed && basename(src).startsWith(".staging-")) {
        stagingMove.failed = true;
        throw new Error("simulated rename failure");
      }
      return actual.moveDir(src, dest);
    },
    removeDir: async (dir: string) => {
      const isInstall = basename(dir) === "test-lib" && basename(dirname(dir)) === "node_modules";
      const isInsideInstall = basename(dirname(dir)) === "test-lib" && basename(dirname(dirname(dir))) === "node_modules";
      if (lockedInstall.armed && (isInstall || isInsideInstall)) {
        lockedInstall.failed = true;
        if (isInstall) await rm(join(dir, actual.INJECTED_MARKER), { force: true });
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return actual.removeDir(dir);
    },
    copyDir: async (src: string, dest: string) => {
      if (restoreCopy.armed && !restoreCopy.failed && basename(dirname(src)) === "backups") {
        restoreCopy.failed = true;
        restoreCopy.markedWhileCopying = await actual.exists(join(dest, actual.INJECTED_MARKER));
        await copyFile(join(src, "package.json"), join(dest, "package.json"));
        throw new Error("simulated crash partway through the restore");
      }
      return actual.copyDir(src, dest);
    },
  };
});

vi.mock("../utils/bin-linker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/bin-linker.js")>();
  return {
    ...actual,
    createBinLinks: async (...args: Parameters<typeof actual.createBinLinks>) => {
      if (bins.failOnce) {
        bins.failOnce = false;
        throw new Error("simulated crash before the bins");
      }
      return actual.createBinLinks(...args);
    },
  };
});

let sb: Sandbox;

const installed = (): string => join(sb.consumer, "node_modules", "test-lib");
const backupDir = (): string => join(sb.consumer, ".knarr", "backups", "test-lib");

beforeEach(async () => {
  sb = await createSandbox();
  stagingMove.armed = false;
  stagingMove.failed = false;
  restoreCopy.armed = false;
  restoreCopy.failed = false;
  restoreCopy.markedWhileCopying = false;
  lockedInstall.armed = false;
  lockedInstall.failed = false;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroySandbox(sb);
});

it("keeps the real install and leaves no stray dirs after a failed backup replacement", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await linkLib(sb);
  await rm(installed(), { recursive: true, force: true });
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.6.0" });
  stagingMove.armed = true;

  const restore = await runCli(restoreCommand, [], { cwd: sb.consumer });
  expect(stagingMove.failed).toBe(true);
  expect(restore.json).toMatchObject({ restored: 0, failed: 1 });
  expect(restore.stderr).toContain(".previous-test-lib");

  await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.6.0");
  expect(await readdir(join(sb.consumer, ".knarr", "backups"))).toEqual([]);
});

it("still refreshes the backup when the move succeeds", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await linkLib(sb);
  await publish(sb.lib);
  expect(await getStoreEntry("test-lib", "1.0.0")).not.toBeNull();
  await rm(installed(), { recursive: true, force: true });
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.6.0" });

  await runCli(restoreCommand, [], { cwd: sb.consumer });

  expect((await readJson(join(backupDir(), "package.json"))).version).toBe("0.6.0");
  expect(await readdir(join(sb.consumer, ".knarr", "backups"))).toEqual(["test-lib"]);
});

it("keeps a restore that stopped partway marked as Knarr's, so a retried remove restores the whole original", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await writeFile(join(installed(), "index.js"), "module.exports = 'original';");
  await linkLib(sb);
  restoreCopy.armed = true;

  await expect(copyBackupIntoPlace(sb.consumer, "test-lib", "npm")).rejects.toThrow("simulated crash");
  expect(restoreCopy.failed).toBe(true);
  expect(restoreCopy.markedWhileCopying).toBe(true);

  const retry = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect(retry.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
  expect(await readdir(installed())).toEqual(["index.js", "package.json"]);
});

async function linkOverOriginal(): Promise<void> {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await writeFile(join(installed(), "index.js"), "module.exports = 'original';");
  await linkLib(sb);
}

async function expectOriginalRestoredByRetry(): Promise<void> {
  const retry = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
  expect(retry.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
  expect(await readdir(installed())).toEqual(["index.js", "package.json"]);
}

it("creates the original's bins when the first remove stopped before it got to them", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0", bin: { tool: "cli.js" } });
  await writeFile(join(installed(), "cli.js"), "");
  await linkLib(sb);
  bins.failOnce = true;

  await expect(copyBackupIntoPlace(sb.consumer, "test-lib", "npm")).rejects.toThrow("simulated crash before the bins");
  await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect(await readdir(join(sb.consumer, "node_modules", ".bin"))).toContain("tool");
  expect(await readdir(installed())).toEqual(["cli.js", "package.json"]);
});

it("keeps the link and its backup when restoring the backup fails, so remove can be retried", async () => {
  await linkOverOriginal();
  restoreCopy.armed = true;

  const first = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect(restoreCopy.failed).toBe(true);
  expect(first.json).toMatchObject({ removedPackages: [], failedPackages: ["test-lib"] });
  expect((await readJson(join(sb.consumer, ".knarr", "state.json"))).links["test-lib"]).toBeDefined();
  await expectOriginalRestoredByRetry();
});

it("restores the original on retry when a locked file stopped the restore from clearing the install", async () => {
  await linkOverOriginal();
  lockedInstall.armed = true;

  const first = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect(lockedInstall.failed).toBe(true);
  expect(first.json).toMatchObject({ removedPackages: [], failedPackages: ["test-lib"] });
  lockedInstall.armed = false;
  await expectOriginalRestoredByRetry();
});

it("restores a linked original on retry when a locked file stopped the restore from clearing the install", async () => {
  const linkedSource = join(sb.consumer, "linked-src");
  await mkdir(linkedSource, { recursive: true });
  await writeJson(join(linkedSource, "package.json"), { name: "test-lib", version: "0.5.0" });
  await mkdir(dirname(installed()), { recursive: true });
  await symlink(linkedSource, installed(), "junction");
  await linkLib(sb);
  lockedInstall.armed = true;

  const first = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect(lockedInstall.failed).toBe(true);
  expect(first.json).toMatchObject({ removedPackages: [], failedPackages: ["test-lib"] });
  lockedInstall.armed = false;
  const retry = await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });
  expect(retry.json).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
  expect((await lstat(installed())).isSymbolicLink()).toBe(true);
  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
});
