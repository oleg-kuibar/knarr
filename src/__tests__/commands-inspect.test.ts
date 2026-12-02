import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import listCommand from "../commands/list.js";
import statusCommand from "../commands/status.js";
import checkCommand from "../commands/check.js";
import restoreCommand from "../commands/restore.js";
import { publish } from "../core/publisher.js";
import { breakInstalledCopy, createSandbox, destroySandbox, linkLib, linkLibWithCli, readJson, runCli, writeJson, type Sandbox } from "./helpers/cli.js";

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  await destroySandbox(sb);
});

async function changeLibAndPublish(): Promise<void> {
  await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "changed";');
  await publish(sb.lib);
}

async function setPublishedAt(entryDir: string, msAgo: number): Promise<void> {
  const metaPath = join(sb.home, "store", entryDir, ".knarr-meta.json");
  const meta = await readJson(metaPath);
  meta.publishedAt = meta.activatedAt = new Date(Date.now() - msAgo).toISOString();
  await writeJson(metaPath, meta);
}

async function replaceInstalledCopy(): Promise<void> {
  const dir = join(sb.consumer, "node_modules", "test-lib");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeJson(join(dir, "package.json"), { name: "test-lib", version: "1.0.0" });
  await writeFile(join(dir, "index.js"), "module.exports = 'registry';");
}

describe("knarr list", () => {
  it("reports no packages in an unlinked project", async () => {
    const run = await runCli(listCommand, [], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toEqual({ packages: [] });
  });

  it("lists a linked package with its build and source", async () => {
    await linkLib(sb);
    const run = await runCli(listCommand, [], { cwd: sb.consumer });
    expect(run.json.packages).toEqual([
      {
        name: "test-lib",
        version: "1.0.0",
        buildId: expect.stringMatching(/^[a-f0-9]{8}$/),
        stale: false,
        sourcePath: sb.lib,
      },
    ]);
  });

  it("marks a link stale once the store holds newer content", async () => {
    await linkLib(sb);
    await changeLibAndPublish();

    const json = await runCli(listCommand, [], { cwd: sb.consumer });
    expect(json.json.packages[0].stale).toBe(true);

    const human = await runCli(listCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("Linked packages (1)");
    expect(human.stdout).toMatch(/test-lib.*\(stale\)/);
  });

  it("reports an empty store", async () => {
    const run = await runCli(listCommand, ["--store"], { cwd: sb.consumer });
    expect(run.json).toEqual({ entries: [], totalSize: 0 });

    const human = await runCli(listCommand, ["--store"], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("Knarr store is empty");
  });

  it("lists store entries with size and consumer counts", async () => {
    await linkLib(sb);
    const second = join(sb.consumer, "..", `${sb.consumer.split(/[\\/]/).pop()}-b`);
    await mkdir(join(second, "node_modules"), { recursive: true });
    await writeJson(join(second, "package.json"), { name: "app-b", version: "1.0.0" });
    await writeFile(join(second, "package-lock.json"), "{}");
    try {
      await linkLib(sb, second);

      const run = await runCli(listCommand, ["--store"], { cwd: sb.consumer });
      expect(run.json.entries).toEqual([
        {
          name: "test-lib",
          version: "1.0.0",
          buildId: expect.stringMatching(/^[a-f0-9]{8}$/),
          publishedAt: expect.any(String),
          sourcePath: sb.lib,
          consumerCount: 2,
          size: expect.any(Number),
        },
      ]);
      expect(run.json.entries[0].size).toBeGreaterThan(0);
      expect(run.json.totalSize).toBe(run.json.entries[0].size);

      const human = await runCli(listCommand, ["--store"], { cwd: sb.consumer, flags: [] });
      expect(human.stdout).toContain("2 consumers");
      expect(human.stdout).toContain(`from: ${sb.lib}`);
    } finally {
      await rm(second, { recursive: true, force: true });
    }
  });

  it("shows how long ago each store entry was published", async () => {
    const ages: [string, number, string][] = [
      ["sec-lib", 5_000, "5s ago"],
      ["min-lib", 3 * 60_000, "3m ago"],
      ["hour-lib", 4 * 3_600_000, "4h ago"],
      ["day-lib", 6 * 86_400_000, "6d ago"],
    ];
    for (const [name] of ages) {
      await writeJson(join(sb.lib, "package.json"), { name, version: "1.0.0", files: ["dist"] });
      await publish(sb.lib);
    }
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", files: ["dist"] });
    await linkLib(sb);
    for (const [name, msAgo] of ages) await setPublishedAt(`${name}@1.0.0`, msAgo);

    const human = await runCli(listCommand, ["--store"], { cwd: sb.consumer, flags: [] });
    for (const [name, , label] of ages) {
      expect(human.stdout).toMatch(new RegExp(`${name}.*published ${label}.*no consumers`));
    }
    expect(human.stdout).toMatch(/test-lib.*1 consumer(?!s)/);
  });

  it("refuses --store together with --history", async () => {
    await linkLib(sb);
    const run = await runCli(listCommand, ["--store", "--history"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("--store and --history list different things");
  });

  it("reports no history in an unlinked project", async () => {
    const run = await runCli(listCommand, ["--history"], { cwd: sb.consumer });
    expect(run.json).toEqual({ history: {} });
  });

  it("lists previous builds of linked packages", async () => {
    await linkLib(sb);
    const firstBuild = (await runCli(listCommand, [], { cwd: sb.consumer })).json.packages[0].buildId;
    await changeLibAndPublish();

    const run = await runCli(listCommand, ["--history"], { cwd: sb.consumer });
    expect(run.json.history["test-lib"]).toEqual([
      {
        buildId: firstBuild,
        publishedAt: expect.any(String),
        replacedAt: expect.any(String),
        contentHash: expect.stringMatching(/^sha256/),
      },
    ]);
    const [entry] = run.json.history["test-lib"];
    expect(new Date(entry.replacedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(entry.publishedAt).getTime()
    );

    const human = await runCli(listCommand, ["--history"], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("1 historical build(s)");
    expect(human.stdout).toContain(firstBuild);
    expect(human.stdout).toMatch(/replaced \d+[smhd] ago/);
  });
});

describe("knarr status", () => {
  it("reports no packages in an unlinked project", async () => {
    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json).toEqual({ packages: [] });
  });

  it("reports a freshly linked package as healthy", async () => {
    await linkLib(sb);
    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages).toEqual([
      {
        name: "test-lib",
        version: "1.0.0",
        buildId: expect.stringMatching(/^[a-f0-9]{8}$/),
        healthy: true,
        issues: [],
      },
    ]);

    const human = await runCli(statusCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toMatch(/OK.*test-lib/);
    expect(human.stdout).toContain(`from ${sb.lib}`);
  });

  it("names every problem with a broken link", async () => {
    await linkLib(sb);
    await changeLibAndPublish();
    await rm(join(sb.consumer, "node_modules", "test-lib"), { recursive: true, force: true });
    await rm(sb.lib, { recursive: true, force: true });

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].healthy).toBe(false);
    expect(run.json.packages[0].issues).toEqual([
      "store has newer content (run knarr update)",
      "missing from node_modules (run knarr restore)",
      `source directory missing: ${sb.lib}`,
    ]);

    const human = await runCli(statusCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("! missing from node_modules (run knarr restore)");
  });

  it("flags deleted and same-size modified files in the installed copy", async () => {
    await linkLibWithCli(sb);
    await breakInstalledCopy(sb);

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].healthy).toBe(false);
    expect(run.json.packages[0].issues).toEqual([
      "node_modules copy differs from the store: 1 missing (dist/index.js), 1 modified (dist/cli.js) (run knarr restore)",
    ]);
  });

  it("flags a file the injector would remove", async () => {
    await linkLib(sb);
    await writeFile(join(sb.consumer, "node_modules", "test-lib", "dist", "stale.js"), "");

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].issues).toEqual([
      "node_modules copy differs from the store: 1 unexpected (dist/stale.js) (run knarr restore)",
    ]);
  });

  it("names the first paths and counts the rest", async () => {
    await linkLib(sb);
    const dist = join(sb.consumer, "node_modules", "test-lib", "dist");
    for (const n of [1, 2, 3, 4, 5]) await writeFile(join(dist, `extra${n}.js`), "");

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].issues).toEqual([
      "node_modules copy differs from the store: 5 unexpected (dist/extra1.js, dist/extra2.js, dist/extra3.js, +2 more) (run knarr restore)",
    ]);
  });

  it("reports one newer-store issue instead of a file diff against a stale link", async () => {
    await linkLib(sb);
    await changeLibAndPublish();

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].issues).toEqual(["store has newer content (run knarr update)"]);
  });

  it("is healthy again after knarr restore", async () => {
    await linkLibWithCli(sb);
    await breakInstalledCopy(sb);
    await runCli(restoreCommand, [], { cwd: sb.consumer });

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0]).toMatchObject({ healthy: true, issues: [] });
  });

  it("flags a copy the package manager replaced", async () => {
    await linkLib(sb);
    await replaceInstalledCopy();

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].healthy).toBe(false);
    expect(run.json.packages[0].issues).toEqual([
      "node_modules copy was replaced by the package manager (run knarr restore)",
    ]);
  });

  it("reports a store entry that was deleted", async () => {
    await linkLib(sb);
    for (const entry of await readdir(join(sb.home, "store"))) {
      await rm(join(sb.home, "store", entry), { recursive: true, force: true });
    }

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].issues).toEqual(["store entry missing"]);
  });

  it("reports a link without a build id as null", async () => {
    await linkLib(sb);
    const statePath = join(sb.consumer, ".knarr", "state.json");
    const state = await readJson(statePath);
    state.links["test-lib"].buildId = "";
    await writeJson(statePath, state);

    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].buildId).toBeNull();
    const human = await runCli(statusCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("[--------]");
  });
});

describe("knarr check", () => {
  it("passes a package whose entry points exist", async () => {
    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.json).toEqual({ issues: [], passed: true });

    const human = await runCli(checkCommand, [], { cwd: sb.lib, flags: [] });
    expect(human.stdout).toContain("All pre-flight checks passed");
  });

  it("exits 0 with warnings when only warnings are found", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", main: "dist/index.js" });

    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json.passed).toBe(true);
    expect(run.json.issues.map((i: { code: string }) => i.code)).toEqual(["EMPTY_FILES"]);

    const human = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toMatch(/WARN.*\[EMPTY_FILES\]/);
    expect(human.stderr).toContain("1 warning(s)");
  });

  it("exits 1 when main points at a file that does not exist", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", files: ["dist"], main: "dist/missing.js" });

    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBe(1);
    expect(run.json.passed).toBe(false);
    expect(run.json.issues).toEqual([
      {
        code: "MISSING_PATH",
        severity: "error",
        message: '"main" points to "dist/missing.js" which is not in the published files',
      },
    ]);
  });

  it("exits 1 when main points into src while files publishes only dist", async () => {
    await mkdir(join(sb.lib, "src"), { recursive: true });
    await writeFile(join(sb.lib, "src", "index.js"), "export {};");
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", type: "module", files: ["dist"], main: "./src/index.js" });

    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBe(1);
    expect(run.json).toEqual({
      passed: false,
      issues: [{ code: "MISSING_PATH", severity: "error", message: '"main" points to "./src/index.js" which is not in the published files' }],
    });
  });

  it("passes when main is in the published files", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", files: ["dist"], main: "./dist/index.js" });

    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toEqual({ issues: [], passed: true });
  });

  it("exits 1 with BIN_PATH_MISSING when a bin target does not exist", async () => {
    await writeJson(join(sb.lib, "package.json"), {
      name: "test-lib",
      version: "1.0.0",
      files: ["dist"],
      main: "dist/index.js",
      bin: { "test-lib": "dist/cli.js" },
    });

    const run = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBe(1);
    expect(run.json.issues.map((i: { code: string }) => i.code)).toEqual(["BIN_PATH_MISSING"]);

    const human = await runCli(checkCommand, [sb.lib], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toMatch(/ERROR.*\[BIN_PATH_MISSING\].*dist\/cli\.js/);
  });

  it("fails a directory without a package.json", async () => {
    const empty = join(sb.lib, "dist");
    const run = await runCli(checkCommand, [empty], { cwd: sb.consumer });
    expect(run.json.passed).toBe(false);
    expect(run.json.issues).toEqual([
      { code: "NO_PACKAGE_JSON", severity: "error", message: "No package.json found" },
    ]);

    const human = await runCli(checkCommand, [empty], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toMatch(/ERROR.*\[NO_PACKAGE_JSON\]/);
    expect(human.stderr).toContain("1 error(s), 0 warning(s)");
  });
});
