import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import publishCommand from "../commands/publish.js";
import pushCommand from "../commands/push.js";
import devCommand from "../commands/dev.js";
import useCommand from "../commands/use.js";
import rollbackCommand from "../commands/rollback.js";
import listCommand from "../commands/list.js";
import { parseArgs } from "citty";
import { exists } from "../utils/fs.js";
import { runInitialWatchPush } from "../core/push-engine.js";
import { runIn } from "./helpers/cli.js";
import { listHistory } from "../core/history.js";
import { createSandbox, destroySandbox, linkLib, runCli, writeJson, type Sandbox } from "./helpers/cli.js";

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  await destroySandbox(sb);
});

const storePackage = (name: string) => join(sb.home, "store", `${name}@1.0.0`, "package");

async function addHook(): Promise<void> {
  await writeFile(
    join(sb.lib, "hook.cjs"),
    'require("node:fs").writeFileSync(require("node:path").join(__dirname, "dist", "from-hook.txt"), "hook");'
  );
  await writeJson(join(sb.lib, "package.json"), {
    name: "test-lib",
    version: "1.0.0",
    main: "dist/index.js",
    files: ["dist"],
    scripts: { prepack: "node hook.cjs" },
  });
}

async function makeWorkspace(packages: Record<string, object>): Promise<string> {
  await writeJson(join(sb.lib, "package.json"), { name: "root", private: true, workspaces: ["packages/*"] });
  for (const [dir, manifest] of Object.entries(packages)) {
    await mkdir(join(sb.lib, "packages", dir, "dist"), { recursive: true });
    await writeJson(join(sb.lib, "packages", dir, "package.json"), manifest);
    await writeFile(join(sb.lib, "packages", dir, "dist", "index.js"), `module.exports = ${JSON.stringify(dir)};`);
  }
  return sb.lib;
}

describe("knarr publish", () => {
  it("publishes the package in the given directory to the store", async () => {
    const run = await runCli(publishCommand, [sb.lib], { cwd: sb.consumer });
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toMatchObject({ name: "test-lib", version: "1.0.0", unchanged: false });
    expect(run.json.elapsed).toEqual(expect.any(Number));
    expect(await exists(join(storePackage("test-lib"), "dist", "index.js"))).toBe(true);
  });

  it("publishes the current directory and skips unchanged content", async () => {
    await runCli(publishCommand, [], { cwd: sb.lib });
    const again = await runCli(publishCommand, [], { cwd: sb.lib });
    expect(again.json).toMatchObject({ name: "test-lib", unchanged: true });
  });

  it("prints pre-flight warnings and still publishes", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", main: "dist/index.js" });
    const run = await runCli(publishCommand, [], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(run.stderr).toContain("[EMPTY_FILES]");
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });

  it("refuses to publish a pre-flight error and leaves the store untouched", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", files: ["dist"], main: "dist/missing.js" });
    const run = await runCli(publishCommand, [], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("[MISSING_PATH]");
    expect(run.stderr).toContain("--no-check");
    expect(await exists(storePackage("test-lib"))).toBe(false);
  });

  it("fails on a directory without package.json", async () => {
    const run = await runCli(publishCommand, [join(sb.lib, "dist")], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("No package.json found");
  });

  it("publishes a package whose exports use a wildcard", async () => {
    await writeJson(join(sb.lib, "package.json"), {
      name: "test-lib",
      version: "1.0.0",
      files: ["dist"],
      main: "dist/index.js",
      exports: { ".": "./dist/index.js", "./*": { types: "./dist/*.d.ts", default: "./dist/*.js" } },
    });
    const run = await runCli(publishCommand, [], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(run.stderr).not.toContain("EXPORTS_PATH_MISSING");
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });

  it("skips pre-flight checks with --no-check", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", files: ["dist"], main: "dist/missing.js" });
    const run = await runCli(publishCommand, ["--no-check"], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(run.stderr).not.toContain("[MISSING_PATH]");
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });

  it("refuses a private package unless --private is passed", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", private: true, files: ["dist"] });

    const refused = await runCli(publishCommand, [], { cwd: sb.lib, flags: [] });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("--private");
    expect(await exists(storePackage("test-lib"))).toBe(false);

    const allowed = await runCli(publishCommand, ["--private"], { cwd: sb.lib });
    expect(allowed.exitCode).toBeUndefined();
    expect(allowed.json.unchanged).toBe(false);
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });

  it("runs the prepack hook by default", async () => {
    await addHook();
    await runCli(publishCommand, [], { cwd: sb.lib });
    expect(await exists(join(storePackage("test-lib"), "dist", "from-hook.txt"))).toBe(true);
  });

  it("skips lifecycle hooks with --no-scripts", async () => {
    await addHook();
    await runCli(publishCommand, ["--no-scripts"], { cwd: sb.lib });
    expect(await exists(join(storePackage("test-lib"), "dist", "from-hook.txt"))).toBe(false);
  });

  it("writes nothing under --dry-run and lists the planned mutations", async () => {
    const run = await runCli(publishCommand, [], { cwd: sb.lib, flags: ["--json", "--dry-run"] });
    expect(run.json).toMatchObject({ name: "test-lib", dryRun: true });
    expect(run.json.mutations.length).toBeGreaterThan(0);
    expect(await exists(join(sb.home, "store"))).toBe(false);

    const human = await runCli(publishCommand, [], { cwd: sb.lib, flags: ["--dry-run"] });
    expect(human.stdout).toContain("[dry-run]");
    expect(await exists(join(sb.home, "store"))).toBe(false);
  });

  it("tells the user that linked projects still have the previous build", async () => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "v2";');

    const run = await runCli(publishCommand, [], { cwd: sb.lib, flags: [] });
    expect(run.stdout).toContain("1 linked project(s) still have the previous build");
    expect(run.stdout).toContain("knarr push");
  });

  it("publishes every workspace package with --recursive", async () => {
    const root = await makeWorkspace({
      a: { name: "pkg-a", version: "1.0.0", main: "dist/index.js", files: ["dist"] },
      b: { name: "pkg-b", version: "1.0.0", main: "dist/index.js", files: ["dist"] },
    });

    const run = await runCli(publishCommand, ["--recursive"], { cwd: root });
    expect(run.json).toMatchObject({ recursive: true, packageCount: 2, published: 2, skipped: 0, failed: 0 });
    expect(await exists(join(storePackage("pkg-a"), "dist", "index.js"))).toBe(true);
    expect(await exists(join(storePackage("pkg-b"), "dist", "index.js"))).toBe(true);

    const again = await runCli(publishCommand, ["-r"], { cwd: root });
    expect(again.json).toMatchObject({ published: 0, skipped: 2, failed: 0 });
  });

  it("counts a workspace package that fails to publish without stopping the others", async () => {
    const root = await makeWorkspace({
      a: { name: "pkg-a", version: "1.0.0", main: "dist/index.js", files: ["dist"] },
      b: { name: "pkg-b", files: ["dist"] },
    });

    const run = await runCli(publishCommand, ["--recursive"], { cwd: root, flags: ["--json"] });
    expect(run.json).toMatchObject({ packageCount: 2, published: 1, failed: 1 });
    expect(await exists(storePackage("pkg-a"))).toBe(true);
    expect(await exists(storePackage("pkg-b"))).toBe(false);
  });

  it("keeps up to package.json#knarr.historyLimit old builds across publishes", async () => {
    await writeJson(join(sb.lib, "package.json"), {
      name: "test-lib",
      version: "1.0.0",
      main: "dist/index.js",
      files: ["dist"],
      knarr: { historyLimit: 2 },
    });
    for (const build of ["one", "two", "three", "four"]) {
      await writeFile(join(sb.lib, "dist", "index.js"), `module.exports = ${JSON.stringify(build)};`);
      await runCli(publishCommand, [], { cwd: sb.lib });
    }
    expect(await listHistory("test-lib", "1.0.0")).toHaveLength(2);
  });

  it("spends no history slot when --force republishes unchanged content", async () => {
    await linkLib(sb);

    const forced = await runCli(pushCommand, ["--force"], { cwd: sb.lib });

    expect(forced.exitCode).toBeUndefined();
    const listed = await runCli(listCommand, ["--history"], { cwd: sb.consumer });
    expect(listed.json.history["test-lib"]).toEqual([]);
  });

  async function publishBuilds(...builds: string[]): Promise<void> {
    for (const build of builds) {
      await writeFile(join(sb.lib, "dist", "index.js"), `module.exports = ${JSON.stringify(build)};`);
      await runCli(publishCommand, [], { cwd: sb.lib });
    }
  }

  async function rollbackTarget(): Promise<string> {
    const [newest] = await listHistory("test-lib", "1.0.0");
    if (!newest) throw new Error("expected history");
    return readFile(join(newest.packageDir, "dist", "index.js"), "utf-8");
  }

  it.each([
    ["a build already in history", ["A", "B", "A", "C"], [], "A"],
    ["a build restored by rollback", ["A", "B", "C"], ["D"], "B"],
    ["a build replaced by rollback and then republished", ["A", "B", "A"], ["A"], "B"],
  ])("makes the build a publish just replaced the rollback target, for %s", async (_case, before, after, expected) => {
    await publishBuilds(...before);
    if (after.length > 0) {
      await runCli(rollbackCommand, ["--yes"], { cwd: sb.lib });
      await publishBuilds(...after);
    }
    expect(await rollbackTarget()).toContain(JSON.stringify(expected));
  });

  it("honors each workspace package's historyLimit on push --all", async () => {
    const root = await makeWorkspace({
      a: { name: "pkg-a", version: "1.0.0", main: "dist/index.js", files: ["dist"], knarr: { historyLimit: 0 } },
    });
    for (const build of ["one", "two"]) {
      await writeFile(join(root, "packages", "a", "dist", "index.js"), `module.exports = ${JSON.stringify(build)};`);
      await runCli(pushCommand, ["--all"], { cwd: root });
    }
    expect(await listHistory("pkg-a", "1.0.0")).toHaveLength(0);
  });

  it("fails --recursive outside a workspace", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "root", version: "1.0.0", workspaces: [] });
    const run = await runCli(publishCommand, ["--recursive"], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("No workspace packages found");
  });
});

describe("pre-flight errors across the publishing commands", () => {
  beforeEach(async () => {
    await writeJson(join(sb.lib, "package.json"), {
      name: "test-lib",
      version: "1.0.0",
      files: ["dist"],
      main: "dist/missing.js",
    });
  });

  it("stops knarr push and leaves the store untouched", async () => {
    const run = await runCli(pushCommand, [], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("[MISSING_PATH]");
    expect(await exists(storePackage("test-lib"))).toBe(false);
  });

  it("publishes on knarr push --no-check", async () => {
    const run = await runCli(pushCommand, ["--no-check"], { cwd: sb.lib, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });

  it("stops knarr use and leaves the store untouched", async () => {
    const run = await runCli(useCommand, [sb.lib, "--skip-build", "--yes"], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("[MISSING_PATH]");
    expect(await exists(storePackage("test-lib"))).toBe(false);
  });

  it("publishes on knarr use --no-check", async () => {
    const run = await runCli(useCommand, [sb.lib, "--skip-build", "--yes", "--no-check"], { cwd: sb.consumer, flags: [] });
    expect(run.exitCode).toBeUndefined();
    expect(await exists(storePackage("test-lib"))).toBe(true);
  });
});

describe("negatable flags", () => {
  it("skips lifecycle hooks on push with --no-scripts", async () => {
    await addHook();
    await runCli(pushCommand, ["--no-scripts"], { cwd: sb.lib });
    expect(await exists(join(storePackage("test-lib"), "dist", "index.js"))).toBe(true);
    expect(await exists(join(storePackage("test-lib"), "dist", "from-hook.txt"))).toBe(false);
  });
});

describe("--notify", () => {
  it.each([
    ["push", pushCommand],
    ["dev", devCommand],
  ])("is unset on %s without the flag, so package.json#knarr.notify applies", (_name, command) => {
    const args = command.args;
    if (!args || typeof args === "function" || args instanceof Promise) throw new Error("expected static args");
    expect(parseArgs([], args)["notify"]).toBeUndefined();
    expect(parseArgs(["--notify"], args)["notify"]).toBe(true);
    expect(parseArgs(["--no-notify"], args)["notify"]).toBe(false);
  });
});

describe("input errors", () => {
  it.each([
    [["--debounce", "abc"], "--debounce"],
    [["--debounce=-5"], "--debounce"],
    [["--cooldown=-3"], "--cooldown"],
    [["--cooldown", "1.5"], "--cooldown"],
  ])("push %j is a usage error that names the flag", async (flags, name) => {
    const run = await runCli(pushCommand, flags, { cwd: sb.lib });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`Invalid ${name} value`);
    expect(run.stderr).toContain("whole number of milliseconds");
  });

  it("dev rejects an invalid --debounce before building or watching", async () => {
    const run = await runCli(devCommand, ["--debounce", "soon"], { cwd: sb.lib });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Invalid --debounce value");
  });

  it("push --watch on a private package fails instead of watching a package that can never publish", async () => {
    await writeJson(join(sb.lib, "package.json"), { name: "test-lib", version: "1.0.0", private: true, files: ["dist"] });

    const run = await runCli(pushCommand, ["--watch", "--skip-build"], { cwd: sb.lib });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(`Package "test-lib" is private`);
    expect(run.stderr).not.toContain("Watching anyway");
  }, 5000);

  it.each([
    ["is not valid JSON", "{ not json", "is corrupt"],
    ["comes from a newer Knarr", JSON.stringify({ version: "99", consumers: {} }), "newer version of Knarr"],
  ])("push and rollback fail when consumers.json %s", async (_label, registry, message) => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "v2";');
    await runCli(pushCommand, [], { cwd: sb.lib });
    await writeFile(join(sb.home, "consumers.json"), registry);

    for (const flags of [["--json"], ["--json", "--dry-run"]]) {
      const push = await runCli(pushCommand, [], { cwd: sb.lib, flags });
      expect(push.exitCode).toBe(1);
      expect(push.stderr).toContain("Cannot push test-lib to its consumers.");
      expect(push.stderr).toContain(message);
    }
    const dev = await runCli(devCommand, ["--skip-build"], { cwd: sb.lib, flags: ["--json", "--dry-run"] });
    expect(dev.exitCode).toBe(1);
    const rollback = await runCli(rollbackCommand, ["--yes"], { cwd: sb.lib });
    expect(rollback.exitCode).toBe(1);
    expect(rollback.json).toMatchObject({ rolledBack: true, pushSucceeded: false });
    expect(rollback.json.pushError).toContain(message);
  });

  it("joins a failed initial push and the watch notice with one period", async () => {
    const run = await runIn(sb.lib, [], () => runInitialWatchPush(() => Promise.reject(new Error("disk full."))));

    expect(run.stderr).toContain("Initial push failed: disk full. Watching anyway.");
    expect(run.stderr).not.toContain("..");
  });

  it("use names the consumer package.json that is not valid JSON and says how to fix it", async () => {
    const consumerManifest = join(sb.consumer, "package.json");
    await writeFile(consumerManifest, `{"name": "test-app",
 "dep`);

    const run = await runCli(useCommand, [sb.lib, "--skip-build", "--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(consumerManifest);
    expect(run.stderr).toContain("is not valid JSON");
    expect(run.stderr).toContain("Fix the JSON syntax");
  });

  it("use explains a .knarr file in the way instead of printing EEXIST", async () => {
    await writeFile(join(sb.consumer, ".knarr"), "not a directory");
    const knarrPath = join(basename(sb.consumer), ".knarr");

    const run = await runCli(useCommand, [sb.lib, "--skip-build", "--yes"], { cwd: sb.consumer });

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("EEXIST");
    expect(run.stderr.split("\n").find((line) => line.includes("Delete or rename"))).toContain(knarrPath);
  });
});
