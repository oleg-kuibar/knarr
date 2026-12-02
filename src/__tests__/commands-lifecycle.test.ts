import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "citty";
import { exists } from "../utils/fs.js";
import { publish } from "../core/publisher.js";
import { registerConsumer } from "../core/tracker.js";
import { addPackageToConsumer } from "../commands/add-flow.js";
import cleanCommand from "../commands/clean.js";
import rollbackCommand from "../commands/rollback.js";
import updateCommand from "../commands/update.js";
import restoreCommand from "../commands/restore.js";
import devCommand from "../commands/dev.js";
import {
  makeTempDir,
  runCli,
  runIn,
  writeConsumer,
  writeLibrary,
} from "./helpers/cli.js";

let knarrHome: string;
let lib: string;
let consumer: string;
const extraDirs: string[] = [];

beforeEach(async () => {
  knarrHome = await makeTempDir("lifecycle-home");
  lib = await makeTempDir("lifecycle-lib");
  consumer = await makeTempDir("lifecycle-consumer");
  process.env.KNARR_HOME = knarrHome;
  await writeLibrary(lib, { content: "one" });
  await writeConsumer(consumer);
});

afterEach(async () => {
  delete process.env.KNARR_HOME;
  for (const dir of [knarrHome, lib, consumer, ...extraDirs.splice(0)]) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  extraDirs.push(dir);
  return dir;
}

function storeDir(name: string, version = "1.0.0"): string {
  return join(knarrHome, "store", `${name}@${version}`);
}

async function linkInto(target: string, packageArg = "test-lib"): Promise<void> {
  const run = await runIn(target, [], () =>
    addPackageToConsumer({ packageArg, emitOutput: false })
  );
  expect(run.exitCode).toBeUndefined();
}

function linkedContent(target = consumer, name = "test-lib"): Promise<string> {
  return readFile(join(target, "node_modules", name, "dist", "index.js"), "utf-8");
}

function storeContent(name = "test-lib"): Promise<string> {
  return readFile(join(storeDir(name), "package", "dist", "index.js"), "utf-8");
}

async function ageStoreEntry(name: string): Promise<void> {
  const metaPath = join(storeDir(name), ".knarr-meta.json");
  const meta = JSON.parse(await readFile(metaPath, "utf-8"));
  meta.publishedAt = meta.activatedAt = new Date(Date.now() - 60 * 60_000).toISOString();
  await writeFile(metaPath, JSON.stringify(meta));
}

async function publishLibrary(name: string, content = "v1"): Promise<string> {
  const dir = await tempDir(`lib-${name}`);
  await writeLibrary(dir, { name, content });
  await publish(dir);
  return dir;
}

describe("clean", () => {
  it("removes stale registrations, old unreferenced entries and old temp dirs, keeping what is linked or recent", async () => {
    await publish(lib);
    await linkInto(consumer);
    await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");
    await publishLibrary("fresh-lib");
    const gone = await tempDir("gone-consumer");
    await rm(gone, { recursive: true, force: true });
    await registerConsumer("ghost-lib", gone);
    const orphan = join(knarrHome, "store", `old-lib@1.0.0.old-${Date.now() - 10 * 60_000}`);
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "leftover.js"), "x".repeat(100));

    const run = await runCli(cleanCommand, ["--yes"], { cwd: consumer, flags: ["--json"] });

    expect(run.exitCode).toBeUndefined();
    const result = run.json;
    expect(result).toMatchObject({
      removedConsumerCount: 1,
      removedPackageCount: 1,
      removedEntryCount: 1,
      removedOrphanCount: 1,
    });
    expect(result.reclaimedBytes).toBeGreaterThanOrEqual(100);
    expect(await exists(storeDir("old-lib"))).toBe(false);
    expect(await exists(orphan)).toBe(false);
    expect(await exists(storeDir("test-lib"))).toBe(true);
    expect(await exists(storeDir("fresh-lib"))).toBe(true);
    const { consumers: registry } = JSON.parse(await readFile(join(knarrHome, "consumers.json"), "utf-8"));
    expect(registry["ghost-lib"]).toBeUndefined();
    expect(registry["test-lib"]).toHaveLength(1);
  });

  it("asks before deleting and keeps everything when the user declines", async () => {
    await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");

    const run = await runCli(cleanCommand, [], { cwd: consumer, flags: [], answers: [false] });

    expect(run.prompts).toEqual(["Remove 1 unreferenced store entry(ies)?"]);
    expect(run.stdout).toContain("Cancelled");
    expect(await exists(storeDir("old-lib"))).toBe(true);
  });

  it("deletes after the user confirms the prompt", async () => {
    await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");
    const orphan = join(knarrHome, "store", `old-lib@1.0.0.tmp-1-${Date.now() - 10 * 60_000}`);
    await mkdir(orphan, { recursive: true });

    const run = await runCli(cleanCommand, [], { cwd: consumer, flags: [], answers: [true] });

    expect(run.prompts).toEqual([
      "Remove 1 unreferenced store entry(ies) and 1 orphaned temp directory(ies)?",
    ]);
    expect(run.stdout).toContain("Removed 1 unreferenced store entry(ies)");
    expect(run.stdout).toContain("Removed 1 orphaned temp directory(ies)");
    expect(await exists(storeDir("old-lib"))).toBe(false);
    expect(await exists(orphan)).toBe(false);
  });

  it("keeps an entry published while it waited for the confirmation", async () => {
    const dir = await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");

    const run = await runCli(cleanCommand, [], {
      cwd: consumer,
      flags: [],
      answers: [
        async () => {
          await publish(dir);
          return true;
        },
      ],
    });

    expect(run.stdout).toContain("Kept old-lib@1.0.0");
    expect(await exists(storeDir("old-lib"))).toBe(true);
  });

  it("keeps an entry linked while it waited for the confirmation", async () => {
    await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");

    await runCli(cleanCommand, [], {
      cwd: consumer,
      flags: [],
      answers: [
        async () => {
          await addPackageToConsumer({ packageArg: "old-lib", emitOutput: false });
          return true;
        },
      ],
    });

    expect(await exists(storeDir("old-lib"))).toBe(true);
  });

  it("preserves every entry of a package whose consumer state is unreadable", async () => {
    await publish(lib);
    await ageStoreEntry("test-lib");
    await registerConsumer("test-lib", consumer);
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    await writeFile(join(consumer, ".knarr", "state.json"), "{not json");

    const run = await runCli(cleanCommand, ["--yes"], { cwd: consumer, flags: [] });

    expect(run.stderr).toContain("1 consumer(s) have corrupt state");
    expect(run.stdout).toContain("Store is clean");
    expect(await exists(storeDir("test-lib"))).toBe(true);
  });

  it("reports what it would remove under --dry-run and leaves the store alone", async () => {
    await publishLibrary("old-lib");
    await ageStoreEntry("old-lib");

    const run = await runCli(cleanCommand, ["--yes"], { cwd: consumer, flags: ["--json", "--dry-run"] });

    const result = run.json;
    expect(result.removedEntryCount).toBe(1);
    expect(result.dryRun).toBe(true);
    expect(result.mutations.length).toBeGreaterThan(0);
    expect(await exists(storeDir("old-lib"))).toBe(true);
  });
});

describe("rollback", () => {
  async function publishTwoBuilds(): Promise<string> {
    const first = await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });
    await runIn(consumer, [], () =>
      addPackageToConsumer({ packageArg: "test-lib", from: lib, skipBuild: true, emitOutput: false })
    );
    expect(await linkedContent()).toContain("two");
    return first.buildId;
  }

  it("restores the previous build and pushes it to linked consumers", async () => {
    const firstBuildId = await publishTwoBuilds();

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: ["--json"] });

    expect(run.exitCode).toBeUndefined();
    expect(run.json).toMatchObject({
      rolledBack: true,
      buildId: firstBuildId,
      pushSucceeded: true,
      pushError: null,
    });
    expect(await storeContent()).toContain("one");
    expect(await linkedContent()).toContain("one");
  });

  it("restores a build chosen by --build-id", async () => {
    const firstBuildId = await publishTwoBuilds();

    const run = await runCli(rollbackCommand, ["--build-id", firstBuildId, "-y"], { cwd: lib, flags: ["--json"] });

    expect(run.json).toMatchObject({ rolledBack: true, buildId: firstBuildId });
    expect(await linkedContent()).toContain("one");
  });

  it("lists the available builds when --build-id is unknown and changes nothing", async () => {
    const firstBuildId = await publishTwoBuilds();

    const run = await runCli(rollbackCommand, ["--build-id", "deadbeef", "--yes"], { cwd: lib, flags: [] });

    expect(run.stderr).toContain("Build deadbeef not found in history");
    expect(run.stdout).toContain(firstBuildId);
    expect(await storeContent()).toContain("two");
  });

  it("keeps the current build when the user declines the prompt", async () => {
    const firstBuildId = await publishTwoBuilds();

    const run = await runCli(rollbackCommand, [], { cwd: lib, flags: ["--json"], answers: [false] });

    expect(run.prompts[0]).toContain(`Restore build ${firstBuildId}`);
    expect(run.json).toMatchObject({ rolledBack: false, buildId: firstBuildId, pushSucceeded: false });
    expect(await storeContent()).toContain("two");
    expect(await linkedContent()).toContain("two");
  });

  it("previews under --dry-run without touching the store or consumers", async () => {
    const firstBuildId = await publishTwoBuilds();

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: ["--json", "--dry-run"] });

    expect(run.json).toMatchObject({ dryRun: true, buildId: firstBuildId, pushSummary: { buildId: firstBuildId } });
    const text = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: ["--dry-run"] });
    expect(text.stdout + text.stderr).toContain("would restore");
    expect(text.stdout + text.stderr).not.toContain("Restored");
    expect(await storeContent()).toContain("two");
    expect(await linkedContent()).toContain("two");
  });

  it("reports that there is nothing to roll back to after a single publish", async () => {
    await publish(lib);

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: ["--json"] });

    expect(run.json).toEqual({
      rolledBack: false,
      buildId: null,
      pushSucceeded: false,
      pushSummary: null,
      pushError: null,
    });
  });

  it("finds the history of a package published from publishConfig.directory", async () => {
    const dist = join(lib, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(
      join(lib, "package.json"),
      JSON.stringify({ name: "test-lib", version: "0.0.0-dev", private: true, publishConfig: { directory: "dist" } })
    );
    await writeFile(
      join(dist, "package.json"),
      JSON.stringify({ name: "dir-lib", version: "2.0.0", main: "index.js", files: ["index.js"] })
    );
    await writeFile(join(dist, "index.js"), 'module.exports = "one";');
    const first = await publish(lib);
    await writeFile(join(dist, "index.js"), 'module.exports = "two";');
    await publish(lib);

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: ["--json"] });

    expect(run.json).toMatchObject({ rolledBack: true, buildId: first.buildId });
    expect(await readFile(join(storeDir("dir-lib", "2.0.0"), "package", "index.js"), "utf-8")).toContain("one");
  });

  it("exits 1 outside a package directory", async () => {
    const empty = await tempDir("no-package");

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: empty, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("No package.json found");
  });

  it("exits 1 when package.json has no version", async () => {
    await writeFile(join(lib, "package.json"), JSON.stringify({ name: "test-lib" }));

    const run = await runCli(rollbackCommand, ["--yes"], { cwd: lib, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("missing name or version");
  });
});

describe("update", () => {
  it("pulls a newer store build into the consumer, then reports it unchanged", async () => {
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });
    await publish(lib);

    const first = await runCli(updateCommand, [], { cwd: consumer, flags: ["--json"] });
    const second = await runCli(updateCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(first.json).toMatchObject({ updated: 1, skipped: 0, missing: 0, failed: 0 });
    expect(await linkedContent()).toContain("two");
    expect(second.json).toMatchObject({ updated: 0, skipped: 1 });
  });

  it("keeps a version that was rolled back after a newer version was published", async () => {
    await publish(lib);
    await writeLibrary(lib, { content: "two" });
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { version: "2.0.0", content: "next" });
    await publish(lib);
    await writeLibrary(lib, { content: "two" });
    await runCli(rollbackCommand, ["--yes"], { cwd: lib });

    const run = await runCli(updateCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ updated: 0, skipped: 1 });
    expect(await linkedContent()).toContain("one");
  });

  it("moves to an older version that was published again unchanged", async () => {
    await publish(lib);
    await writeLibrary(lib, { version: "2.0.0", content: "next" });
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "one" });
    await publish(lib);

    await runCli(updateCommand, [], { cwd: consumer });

    expect(await linkedContent()).toContain("one");
  });

  it("updates only the named package", async () => {
    await publish(lib);
    await publishLibrary("other-lib", "o1");
    await linkInto(consumer);
    await linkInto(consumer, "other-lib");
    await writeLibrary(lib, { content: "two" });
    await publish(lib);
    await publishLibrary("other-lib", "o2");

    const run = await runCli(updateCommand, ["test-lib"], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ updated: 1, skipped: 0 });
    expect(await linkedContent()).toContain("two");
    expect(await linkedContent(consumer, "other-lib")).toContain("o1");
  });

  it("counts a link whose store entry is gone as missing", async () => {
    await publish(lib);
    await linkInto(consumer);
    await rm(storeDir("test-lib"), { recursive: true, force: true });

    const run = await runCli(updateCommand, [], { cwd: consumer, flags: [] });

    expect(run.stderr).toContain("Store entry missing for test-lib");
    expect(run.stdout).toContain("1 missing");
  });

  it("counts an injection that throws as failed", async () => {
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });
    await publish(lib);
    await rm(join(storeDir("test-lib"), "package"), { recursive: true, force: true });

    const run = await runCli(updateCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ updated: 0, failed: 1 });
  });

  it("reports no links in a fresh consumer", async () => {
    const run = await runCli(updateCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toEqual({ updated: 0, skipped: 0, missing: 0, failed: 0, elapsed: expect.any(Number) });
  });

  it("exits 1 for a package that is not linked", async () => {
    await publish(lib);
    await linkInto(consumer);

    const run = await runCli(updateCommand, ["not-linked"], { cwd: consumer, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('Package "not-linked" is not linked');
  });

  it("reports the preview under --dry-run instead of claiming an update", async () => {
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });
    await publish(lib);

    const run = await runCli(updateCommand, [], { cwd: consumer, flags: ["--dry-run"] });

    expect(run.stdout).toContain("[dry-run]");
    expect(run.stdout).toContain("mutation(s) would be performed");
    expect(run.stdout).not.toContain("Updated test-lib");
    expect(await linkedContent()).not.toContain("two");
  });
});

describe("restore", () => {
  it("re-injects linked packages after an install wiped node_modules", async () => {
    await publish(lib);
    await linkInto(consumer);
    await rm(join(consumer, "node_modules"), { recursive: true, force: true });
    await rm(join(consumer, ".knarr", "restore.cjs"), { force: true });

    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ restored: 1, failed: 0, failedPackages: [] });
    expect(await linkedContent()).toContain("one");
    expect(await exists(join(consumer, ".knarr", "restore.cjs"))).toBe(true);
  });

  it("reports packages whose store entry is gone as failed", async () => {
    await publish(lib);
    await linkInto(consumer);
    await rm(storeDir("test-lib"), { recursive: true, force: true });

    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ restored: 0, failed: 1, failedPackages: ["test-lib"] });
  });

  it("reports an injection that throws as failed", async () => {
    await publish(lib);
    await linkInto(consumer);
    await rm(join(consumer, "node_modules"), { recursive: true, force: true });
    await writeFile(join(consumer, "node_modules"), "");

    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: [] });

    expect(run.stderr).toContain("Failed to restore test-lib");
    expect(run.stdout).toContain("0 restored, 1 failed");
  });

  it("prints nothing with --silent when no packages are linked", async () => {
    const run = await runCli(restoreCommand, ["--silent"], { cwd: consumer, flags: [] });

    expect(run.stdout).toBe("");
    expect(run.exitCode).toBeUndefined();
  });

  it("says so when no packages are linked", async () => {
    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: [] });

    expect(run.stdout).toContain("No linked packages");
  });

  it("leaves a wiped node_modules alone under --dry-run", async () => {
    await publish(lib);
    await linkInto(consumer);
    await rm(join(consumer, "node_modules"), { recursive: true, force: true });

    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: ["--json", "--dry-run"] });

    expect(run.json).toMatchObject({ restored: 1, dryRun: true });
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("refuses a Yarn PnP project with exit 1", async () => {
    await writeFile(join(consumer, ".pnp.cjs"), "");

    const run = await runCli(restoreCommand, [], { cwd: consumer, flags: [] });

    expect(run.exitCode).toBe(1);
  });
});

describe("dev", () => {
  async function runDevUntilWatching(dir: string, rawArgs: string[]) {
    const before = {
      SIGINT: new Set(process.listeners("SIGINT")),
      SIGTERM: new Set(process.listeners("SIGTERM")),
      SIGHUP: new Set(process.listeners("SIGHUP")),
    };
    const added = (signal: keyof typeof before) =>
      process.listeners(signal).filter((listener) => !before[signal].has(listener));
    let watching = false;
    const run = await runIn(dir, rawArgs, async () => {
      const dev = runCommand(devCommand, { rawArgs });
      for (let i = 0; i < 400 && added("SIGINT").length === 0; i++) await delay(25);
      watching = added("SIGINT").length > 0;
      for (const listener of added("SIGINT")) {
        process.removeListener("SIGINT", listener);
        listener("SIGINT");
      }
      await dev;
    });
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      expect(added(signal).length).toBe(watching ? 1 : 0);
      for (const listener of added(signal)) process.removeListener(signal, listener);
    }
    return { ...run, watching };
  }

  it("pushes the current output to consumers, watches, and stops on Ctrl+C", async () => {
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });

    const run = await runDevUntilWatching(lib, ["--skip-build", "--no-scripts"]);

    expect(run.watching).toBe(true);
    expect(run.stdout).toContain("Stopping watcher");
    expect(await linkedContent()).toContain("two");
  });

  it("skips the initial push when the initial build fails", async () => {
    await publish(lib);
    await linkInto(consumer);
    await writeLibrary(lib, { content: "two" });
    await writeFile(join(lib, "fail.cjs"), "process.exit(1);");

    const run = await runDevUntilWatching(lib, ["--build", "node fail.cjs"]);

    expect(run.watching).toBe(true);
    expect(run.stderr).toContain("Initial build failed");
    expect(await linkedContent()).toContain("one");
  });

  it("--all pushes every workspace package, watches, and stops on Ctrl+C", async () => {
    const root = await tempDir("dev-workspace");
    const pkgDir = join(root, "packages", "test-lib");
    await writeFile(join(root, "package.json"), JSON.stringify({ private: true }));
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await mkdir(pkgDir, { recursive: true });
    await writeLibrary(pkgDir, { content: "one" });
    await publish(pkgDir);
    await linkInto(consumer);
    await writeLibrary(pkgDir, { content: "two" });

    const run = await runDevUntilWatching(pkgDir, ["--all", "--skip-build", "--no-scripts"]);

    expect(run.watching).toBe(true);
    expect(await linkedContent()).toContain("two");
  });
});

describe("first add", () => {
  it("warns once about a postinstall script it leaves alone", async () => {
    await writeConsumer(consumer, { scripts: { postinstall: "nuxt prepare" } });
    await publish(lib);

    const run = await runIn(consumer, [], () =>
      addPackageToConsumer({ packageArg: "test-lib", emitOutput: false })
    );

    expect(run.exitCode).toBeUndefined();
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output.match(/Existing postinstall script found/g)).toHaveLength(1);
  });
});
