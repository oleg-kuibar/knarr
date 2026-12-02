import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { platform } from "node:os";
import { exists } from "../utils/fs.js";
import { suppressHumanOutput } from "../utils/output.js";
import { publish } from "../core/publisher.js";
import { readConsumerState } from "../core/tracker.js";
import {
  addPackageToConsumer,
  parsePackageArg,
  readPackageNameFromSource,
} from "../commands/add-flow.js";
import addCommand from "../commands/add.js";
import initCommand from "../commands/init.js";
import migrateCommand, { runMigrate } from "../commands/migrate.js";
import removeCommand from "../commands/remove.js";
import {
  makeTempDir,
  runCli,
  runIn,
  writeConsumer,
  writeLibrary,
} from "./helpers/cli.js";

const originalPath = process.env.PATH;
let knarrHome: string;
let lib: string;
let consumer: string;
const extraDirs: string[] = [];

beforeEach(async () => {
  knarrHome = await makeTempDir("adopt-home");
  lib = await makeTempDir("adopt-lib");
  consumer = await makeTempDir("adopt-consumer");
  process.env.KNARR_HOME = knarrHome;
  await writeLibrary(lib, { content: "one" });
  await writeConsumer(consumer);
});

afterEach(async () => {
  delete process.env.KNARR_HOME;
  process.env.PATH = originalPath;
  for (const dir of [knarrHome, lib, consumer, ...extraDirs.splice(0)]) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  extraDirs.push(dir);
  return dir;
}

async function installFakeNpm(
  exitCode: number,
  { prune = [], forgetLinks = [] }: { prune?: string[]; forgetLinks?: string[] } = {}
): Promise<() => Promise<string[][]>> {
  const bin = await tempDir("fake-npm");
  const log = join(bin, "calls.json");
  await writeFile(
    join(bin, "npm.cjs"),
    [
      `const fs = require("node:fs");`,
      `const log = ${JSON.stringify(log)};`,
      `const calls = fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : [];`,
      `fs.writeFileSync(log, JSON.stringify([...calls, process.argv.slice(2)]));`,
      `process.stdout.write("fake npm stdout\\n");`,
      `for (const dir of ${JSON.stringify(prune)}) fs.rmSync(dir, { recursive: true, force: true });`,
      `const statePath = ${JSON.stringify(join(consumer, ".knarr", "state.json"))};`,
      `const forget = ${JSON.stringify(forgetLinks)};`,
      `if (forget.length > 0) {`,
      `  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));`,
      `  for (const name of forget) delete state.links[name];`,
      `  fs.writeFileSync(statePath, JSON.stringify(state));`,
      `}`,
      `process.exit(${exitCode});`,
    ].join("\n")
  );
  if (platform() === "win32") {
    await writeFile(join(bin, "npm.cmd"), `@node "%~dp0npm.cjs" %*\r\n`);
  } else {
    await writeFile(join(bin, "npm"), `#!/bin/sh\nexec node "$(dirname "$0")/npm.cjs" "$@"\n`);
    await chmod(join(bin, "npm"), 0o755);
  }
  process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
  return async () => ((await exists(log)) ? readJson(log) : []);
}

function add(flags: string[], options: Parameters<typeof addPackageToConsumer>[0], answers: unknown[] = []) {
  return runIn(consumer, flags, () => addPackageToConsumer({ emitOutput: false, ...options }), answers);
}

function linkedContent(name = "test-lib"): Promise<string> {
  return readFile(join(consumer, "node_modules", name, "dist", "index.js"), "utf-8");
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf-8"));
}

describe("add: package argument", () => {
  it.each([
    ["test-lib", { name: "test-lib", version: null }],
    ["test-lib@1.2.3", { name: "test-lib", version: "1.2.3" }],
    ["@scope/lib", { name: "@scope/lib", version: null }],
    ["@scope/lib@2.0.0", { name: "@scope/lib", version: "2.0.0" }],
    ["@scope", { name: "@scope", version: null }],
  ])("parses %s", (arg, expected) => {
    expect(parsePackageArg(arg)).toEqual(expected);
  });

  it("exits 1 for an invalid package name", async () => {
    const run = await add([], { packageArg: "Bad Name!" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('Invalid package name "Bad Name!"');
  });

  it("exits 1 for an invalid pinned version", async () => {
    const run = await add([], { packageArg: "test-lib@../escape" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('Invalid package version "../escape"');
  });

  it("exits 1 when the package is not in the store", async () => {
    const run = await add([], { packageArg: "test-lib@2.0.0" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('Package "test-lib@2.0.0" not found in store');
    expect(run.stderr.split("Suggestion: Run 'knarr publish'")).toHaveLength(2);
    expect(run.stdout).not.toContain("knarr publish");
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("keeps the not-in-store suggestion on stderr under --json", async () => {
    const run = await add(["--json"], { packageArg: "test-lib@2.0.0" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Suggestion: Run 'knarr publish'");
    expect(run.stdout).toBe("");
  });

  it("prints a refusal without a stack trace, with or without --verbose", async () => {
    await publish(lib);
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    await writeFile(join(consumer, ".knarr", "state.json"), "{not json");

    const plain = await runCli(addCommand, ["test-lib"], { cwd: consumer, flags: [] });
    const verbose = await runCli(addCommand, ["test-lib"], { cwd: consumer, flags: ["--verbose"] });

    for (const run of [plain, verbose]) {
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("is corrupt");
      expect(run.stderr).not.toMatch(/\n\s+at /);
      expect(run.stderr).not.toContain("process.exit");
    }
  });

  it("exits 1 in a Yarn PnP consumer without touching it", async () => {
    await publish(lib);
    await writeFile(join(consumer, ".pnp.cjs"), "");

    const run = await add([], { packageArg: "test-lib" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Yarn PnP mode is not compatible with Knarr");
    expect(await exists(join(consumer, ".knarr"))).toBe(false);
  });

  it("warns that Deno will not read the linked package when nodeModulesDir is not manual", async () => {
    await publish(lib);
    await writeFile(join(consumer, "deno.json"), '{ "nodeModulesDir": "auto" }');

    const run = await add([], { packageArg: "test-lib" });

    expect(await linkedContent()).toContain("one");
    expect(run.stderr).toContain(`Deno won't see linked packages: deno.json sets "nodeModulesDir": "auto"`);
  });
});

describe("add: linking", () => {
  it("links a pinned scoped version, then reports re-links and version switches", async () => {
    await writeLibrary(lib, { name: "@scope/lib", version: "1.0.0", content: "v1" });
    await publish(lib);
    await writeLibrary(lib, { name: "@scope/lib", version: "2.0.0", content: "v2" });
    await publish(lib);

    const pinned = await add([], { packageArg: "@scope/lib@1.0.0" });
    const again = await add([], { packageArg: "@scope/lib@1.0.0" });
    const switched = await add([], { packageArg: "@scope/lib@2.0.0" });

    expect(pinned.value?.version).toBe("1.0.0");
    expect(pinned.stdout).toContain("Auto-initialized knarr");
    expect(again.stdout).toContain("Updating @scope/lib@1.0.0 (already linked)");
    expect(switched.stdout).toContain("Updating @scope/lib: 1.0.0 -> 2.0.0");
    expect(await linkedContent("@scope/lib")).toContain("v2");
  });

  it("backs up an existing install and records the backup", async () => {
    await publish(lib);
    await mkdir(join(consumer, "node_modules", "test-lib"), { recursive: true });
    await writeFile(
      join(consumer, "node_modules", "test-lib", "package.json"),
      JSON.stringify({ name: "test-lib", version: "0.9.0" })
    );

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Backed up existing test-lib installation");
    const state = await readJson(join(consumer, ".knarr", "state.json"));
    expect(state.links["test-lib"].backupExists).toBe(true);
    expect(await linkedContent()).toContain("one");
  });

  it("prints the result as JSON", async () => {
    await publish(lib);

    const run = await runIn(consumer, ["--json"], () => {
      suppressHumanOutput();
      return addPackageToConsumer({ packageArg: "test-lib" });
    });

    expect(run.json).toMatchObject({
      package: "test-lib",
      version: "1.0.0",
      buildCmd: null,
      buildRan: false,
      buildSkipped: false,
      nextSteps: [],
    });
  });
});

describe("add: reading the source package", () => {
  it.each([
    ["the path does not exist", async (dir: string) => rm(dir, { recursive: true, force: true }), "Source path not found"],
    ["there is no package.json", async (dir: string) => rm(join(dir, "package.json")), "No package.json found"],
    ["package.json is not JSON", async (dir: string) => writeFile(join(dir, "package.json"), "{oops"), "Could not read package.json"],
    ["package.json has no name", async (dir: string) => writeFile(join(dir, "package.json"), "{}"), "must include a package name"],
  ])("exits 1 when %s", async (_case, breakSource, message) => {
    await breakSource(lib);

    const run = await runIn(consumer, [], () => readPackageNameFromSource(lib));

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(message);
  });

  it("returns the trimmed package name", async () => {
    await writeFile(join(lib, "package.json"), JSON.stringify({ name: " test-lib " }));

    const run = await runIn(consumer, [], () => readPackageNameFromSource(lib));

    expect(run.value).toBe("test-lib");
  });
});

describe("add --from: building the source", () => {
  async function withBuildScript(): Promise<void> {
    await writeLibrary(lib, { content: "one", extra: { scripts: { build: "fake-build" } } });
    await writeFile(join(lib, "package-lock.json"), "{}");
  }

  it("warns that --build is ignored when --skip-build is set", async () => {
    const run = await add([], { packageArg: "test-lib", from: lib, build: "node build.js", skipBuild: true });

    expect(run.stderr).toContain("--skip-build was provided; ignoring --build");
    expect(run.value).toMatchObject({ buildCmd: null, buildRan: false, buildSkipped: true });
    expect(run.value?.nextSteps).toEqual([
      expect.stringMatching(new RegExp(`^cd \S*${basename(lib)} && (npx )?knarr dev$`)),
    ]);
    expect(await linkedContent()).toContain("one");
  });

  it("publishes without building when no build script exists", async () => {
    const run = await add([], { packageArg: "test-lib", from: lib });

    expect(run.value).toMatchObject({ buildCmd: null, buildRan: false, buildSkipped: false });
    expect(run.prompts).toEqual([]);
  });

  it("asks before running a detected build and skips it when declined", async () => {
    await withBuildScript();

    const run = await add([], { packageArg: "test-lib", from: lib }, [false]);

    expect(run.prompts).toEqual(["Run detected build command before publishing? (npm run build)"]);
    expect(run.value).toMatchObject({ buildCmd: "npm run build", buildRan: false, buildSkipped: true });
    expect(await linkedContent()).toContain("one");
  });

  it("runs a detected build without asking in JSON mode, as a non-interactive run does", async () => {
    await writeLibrary(lib, { content: "one", extra: { scripts: { build: "node build.cjs" } } });
    await writeFile(join(lib, "package-lock.json"), "{}");
    await writeFile(
      join(lib, "build.cjs"),
      `require("node:fs").writeFileSync("dist/index.js", 'module.exports = "built";');`
    );

    const run = await add(["--json"], { packageArg: "test-lib", from: lib });

    expect(run.prompts).toEqual([]);
    expect(run.value).toMatchObject({ buildCmd: "npm run build", buildRan: true, buildSkipped: false });
    expect(await linkedContent()).toContain("built");
  });

  it("exits 1 when the build fails and suggests installing or --skip-build", async () => {
    await writeFile(join(lib, "fail.cjs"), "process.exit(3);");

    const run = await add([], { packageArg: "test-lib", from: lib, build: "node fail.cjs" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Build command failed: node fail.cjs");
    expect(run.stderr).toContain("has no node_modules");
    expect(run.stderr).toContain("--skip-build");
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("writes nothing under --dry-run", async () => {
    await add(["--dry-run"], { packageArg: "test-lib", from: lib, build: "node build.js" });

    expect(await exists(join(knarrHome, "store"))).toBe(false);
    expect(await exists(join(consumer, ".knarr"))).toBe(false);
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("previews linking a never-published source under --dry-run instead of exiting 1", async () => {
    const run = await add(["--dry-run"], { packageArg: "test-lib", from: lib, build: "node build.js" });

    expect(run.stderr).not.toContain("not found in store");
    expect(run.exitCode).toBeUndefined();
    expect(run.stdout).toContain("Would link test-lib@1.0.0");
    expect(await exists(join(knarrHome, "store"))).toBe(false);
    expect(await exists(join(consumer, ".knarr"))).toBe(false);
  });

  async function publishNewerVersionElsewhere(): Promise<void> {
    const other = await tempDir("adopt-lib-v2");
    await writeLibrary(other, { version: "2.0.0", content: "two" });
    await publish(other);
  }

  it("links the version it published, not a newer one already in the store", async () => {
    await add([], { packageArg: "test-lib", from: lib });
    await publishNewerVersionElsewhere();

    const run = await add([], { packageArg: "test-lib", from: lib });

    expect(run.value).toMatchObject({ version: "1.0.0" });
    expect(await linkedContent()).toContain("one");
  });

  it("previews the version it would publish under --dry-run, not a newer one in the store", async () => {
    await publishNewerVersionElsewhere();

    const run = await add(["--dry-run"], { packageArg: "test-lib", from: lib });

    expect(run.exitCode).toBeUndefined();
    expect(run.stdout).toContain("Would link test-lib@1.0.0");
  });

  it("previews a build it would run instead of checking for that build's output", async () => {
    await rm(join(lib, "dist"), { recursive: true });

    const unbuilt = await add(["--dry-run"], { packageArg: "test-lib", from: lib, build: "node build.js" });
    expect(unbuilt.exitCode).toBeUndefined();
    expect(unbuilt.stdout).toContain("Would link test-lib@1.0.0");

    const skipped = await add(["--dry-run"], { packageArg: "test-lib", from: lib, skipBuild: true });
    expect(skipped.stderr).toContain("MISSING_PATH");
    expect(skipped.exitCode).toBe(1);
  });

  it("does not preview the old build in the store as the one it would link", async () => {
    await add([], { packageArg: "test-lib", from: lib });
    await writeFile(join(lib, "dist", "added.js"), "export {};\n");

    const run = await add(["--dry-run"], { packageArg: "test-lib", from: lib });

    expect(run.stdout).toContain("not listed until this build is in the store");
    expect(run.stdout).not.toContain("already up to date");
  });

  it.each([
    ["a different package name", "other-lib", "other-lib"],
    ["a different pinned version", "test-lib@2.0.0", "test-lib@2.0.0"],
  ])("fails a --dry-run preview for %s, like the real run", async (_case, packageArg, missing) => {
    const run = await add(["--dry-run"], { packageArg, from: lib, build: "node build.js" });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(`Package "${missing}" not found in store`);
  });

  it("points a workspace member at dev --all from the workspace root", async () => {
    const root = await tempDir("adopt-workspace");
    const member = join(root, "packages", "test-lib");
    await writeFile(join(root, "package.json"), JSON.stringify({ private: true }));
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await mkdir(member, { recursive: true });
    await writeLibrary(member);

    const run = await add([], { packageArg: "test-lib", from: member, skipBuild: true });

    expect(run.stdout).toContain("dev --all");
  });
});

describe("add: missing transitive dependencies", () => {
  async function libWithDependency(): Promise<void> {
    await writeLibrary(lib, { content: "one", extra: { dependencies: { "left-pad": "^1.0.0" } } });
    await publish(lib);
  }

  it("prints the install command when the user declines to install", async () => {
    await libWithDependency();

    const run = await add([], { packageArg: "test-lib" }, [false]);

    expect(run.prompts).toEqual(["Install 1 missing dependencies? (left-pad@^1.0.0)"]);
    expect(run.stderr).toContain("Missing transitive dependencies: left-pad@^1.0.0");
    expect(run.stderr).toContain("Run: npm install left-pad@^1.0.0");
  });

  it("installs the range the library declares with --yes", async () => {
    await writeLibrary(lib, { content: "one", extra: { dependencies: { "left-pad": ">=1.0.0 <2 || 3.x" } } });
    await publish(lib);
    const npmCalls = await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(await npmCalls()).toEqual([["install", "left-pad@>=1.0.0 <2 || 3.x"]]);
    expect(run.stdout).toContain("Installing missing dependencies: left-pad@>=1.0.0 <2 || 3.x");
    expect(run.stdout).toContain("Installed missing dependencies");
  });

  it("installs with --json --yes and reports the install in the JSON result", async () => {
    await libWithDependency();
    const npmCalls = await installFakeNpm(0);

    const run = await add(["--json"], { packageArg: "test-lib", yes: true, emitOutput: true });

    expect(await npmCalls()).toEqual([["install", "left-pad@^1.0.0"]]);
    expect(run.json.missingDependencies).toEqual([
      { name: "left-pad", range: "^1.0.0", status: "installed" },
    ]);
  });

  it("skips the install under --json without --yes and says so on stderr", async () => {
    await libWithDependency();
    const npmCalls = await installFakeNpm(0);

    const run = await add(["--json"], { packageArg: "test-lib", emitOutput: true });

    expect(run.prompts).toEqual([]);
    expect(await npmCalls()).toEqual([]);
    expect(run.json.missingDependencies).toEqual([
      { name: "left-pad", range: "^1.0.0", status: "skipped" },
    ]);
    expect(run.stderr).toContain("Run: npm install left-pad@^1.0.0");
    expect(await linkedContent()).toContain("one");
  });

  it("prints the manual command when the confirmed install fails", async () => {
    await libWithDependency();
    await installFakeNpm(1);

    const run = await add([], { packageArg: "test-lib" }, [true]);

    expect(run.stderr).toContain("Install failed. Run manually: npm install left-pad@^1.0.0");
    expect(run.value?.missingDependencies).toEqual([
      { name: "left-pad", range: "^1.0.0", status: "failed" },
    ]);
    expect(await linkedContent()).toContain("one");
  });

  it("prints the manual command when the --yes install fails", async () => {
    await libWithDependency();
    await installFakeNpm(1);

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(run.stderr).toContain("Install failed. Run manually: npm install left-pad@^1.0.0");
  });

  it("installs without holding the link lock, so the restore hook the install runs can take it", async () => {
    await publish(lib);
    expect((await add([], { packageArg: "test-lib" })).exitCode).toBeUndefined();
    await libWithDependency();
    const bin = await tempDir("fake-npm");
    if (platform() === "win32") {
      await writeFile(join(bin, "npm.cmd"), `@dir /b "%KNARR_HOME%\\locks" 2>nul | findstr . >nul && exit /b 1\r\n@exit /b 0\r\n`);
    } else {
      await writeFile(join(bin, "npm"), `#!/bin/sh\n[ -n "$(ls "$KNARR_HOME/locks")" ] && exit 1\nexit 0\n`);
      await chmod(join(bin, "npm"), 0o755);
    }
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(run.stdout).toContain("Installed missing dependencies");
    expect(run.stderr).not.toContain("Install failed");
  });

  it("only records the install under --dry-run", async () => {
    await libWithDependency();

    const run = await add(["--dry-run"], { packageArg: "test-lib", yes: true });

    expect(run.stdout).toContain("[dry-run] Would install missing dependencies: left-pad@^1.0.0");
    expect(run.stdout).not.toContain("Installed missing dependencies");
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("never hands a protocol or hostile range to the package manager", async () => {
    const hostile = {
      "dep-workspace": "workspace:*",
      "dep-catalog": "catalog:",
      "dep-file": "file:../dep",
      "dep-link": "link:../dep",
      "dep-git": "git+https://example.com/dep.git",
      "dep-github": "user/dep#main",
      "dep-alias": "npm:left-pad@1.3.0",
      "dep-url": "https://example.com/dep.tgz",
      "dep-shell": "1.0.0 && calc",
      "dep-quote": '1.0.0" & calc & "',
      "dep-percent": "%PATH%",
      "dep-newline": "1.0.0\ncalc",
      "dep-flag": "1.0.0 --registry=https://evil.example",
      "dep-dot": "..",
    };
    await writeLibrary(lib, { content: "one", extra: { dependencies: { ...hostile, "left-pad": "~1.3.0" } } });
    await publish(lib);
    const npmCalls = await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(await npmCalls()).toEqual([["install", "left-pad@~1.3.0"]]);
    const statuses = Object.fromEntries(
      (run.value?.missingDependencies ?? []).map((dep) => [dep.name, dep.status])
    );
    expect(statuses).toEqual({
      ...Object.fromEntries(Object.keys(hostile).map((name) => [name, "manual"])),
      "left-pad": "installed",
    });
    expect(run.stderr).toContain('dep-git declares "git+https://example.com/dep.git"');
    expect(run.stderr).not.toContain("\ncalc");
  });

  it("links a workspace sibling instead of fetching it from the registry", async () => {
    const root = await tempDir("adopt-siblings");
    const member = join(root, "packages", "test-lib");
    const sibling = join(root, "packages", "core");
    await writeFile(join(root, "package.json"), JSON.stringify({ private: true }));
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await mkdir(member, { recursive: true });
    await writeLibrary(sibling, { name: "@bt/core" });
    await writeLibrary(member, { extra: { dependencies: { "@bt/core": "workspace:*" } } });
    const npmCalls = await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib", from: member, skipBuild: true, yes: true });

    expect(await npmCalls()).toEqual([]);
    expect(run.value?.missingDependencies).toEqual([
      { name: "@bt/core", range: "1.0.0", status: "local" },
    ]);
    expect(run.stderr).toContain(`knarr add @bt/core --from ${sibling}`);
  });

  it("links a package from the Knarr store instead of fetching it from the registry", async () => {
    const other = await tempDir("adopt-store-dep");
    await writeLibrary(other, { name: "store-dep" });
    await publish(other);
    await writeLibrary(lib, { content: "one", extra: { dependencies: { "store-dep": "^1.0.0" } } });
    await publish(lib);
    const npmCalls = await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(await npmCalls()).toEqual([]);
    expect(run.value?.missingDependencies).toEqual([
      { name: "store-dep", range: "^1.0.0", status: "local" },
    ]);
    expect(run.stderr).toContain("knarr add store-dep");
  });

  it("re-links the consumer's other packages that the install pruned", async () => {
    const other = await tempDir("adopt-other");
    await writeLibrary(other, { name: "other-lib", content: "other" });
    await publish(other);
    expect((await add([], { packageArg: "other-lib" })).exitCode).toBeUndefined();
    await libWithDependency();
    const npmCalls = await installFakeNpm(0, { prune: [join(consumer, "node_modules", "other-lib")] });

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(await npmCalls()).toHaveLength(1);
    expect(run.exitCode).toBeUndefined();
    expect(await linkedContent("other-lib")).toContain("other");
    expect(await linkedContent()).toContain("one");
  });

  it("does not re-link a package that was unlinked while the install ran", async () => {
    const other = await tempDir("adopt-other");
    await writeLibrary(other, { name: "other-lib", content: "other" });
    await publish(other);
    expect((await add([], { packageArg: "other-lib" })).exitCode).toBeUndefined();
    await libWithDependency();
    await installFakeNpm(0, {
      prune: [join(consumer, "node_modules", "other-lib")],
      forgetLinks: ["other-lib"],
    });

    const run = await add([], { packageArg: "test-lib", yes: true });

    expect(run.exitCode).toBeUndefined();
    expect(await exists(join(consumer, "node_modules", "other-lib"))).toBe(false);
    const { state } = await readConsumerState(consumer);
    expect(Object.keys(state.links)).toEqual(["test-lib"]);
  });

  it("does not prompt in JSON mode", async () => {
    await libWithDependency();

    const run = await add(["--json"], { packageArg: "test-lib" });

    expect(run.prompts).toEqual([]);
    expect(await linkedContent()).toContain("one");
  });
});

describe("add: bundler and Tailwind config", () => {
  beforeEach(async () => {
    await publish(lib);
  });

  it("adds the package to Next.js transpilePackages", async () => {
    const config = join(consumer, "next.config.js");
    await writeFile(config, "module.exports = {\n  reactStrictMode: true,\n};\n");

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Added test-lib to transpilePackages in next.config.js");
    expect(await readFile(config, "utf-8")).toContain("transpilePackages");
  });

  it("configures Next.js, not the Vitest config beside it", async () => {
    const config = join(consumer, "next.config.js");
    await writeFile(config, "module.exports = {\n  reactStrictMode: true,\n};\n");
    const vitestConfig = join(consumer, "vitest.config.ts");
    const vitestContent = 'import { defineConfig } from "vitest/config";\nexport default defineConfig({\n  plugins: [],\n});\n';
    await writeFile(vitestConfig, vitestContent);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Added test-lib to transpilePackages in next.config.js");
    expect(await readFile(vitestConfig, "utf-8")).toBe(vitestContent);
  });

  it("prints manual Next.js instructions for a wrapped config", async () => {
    const config = join(consumer, "next.config.js");
    const content = "module.exports = withPlugins({ reactStrictMode: true });\n";
    await writeFile(config, content);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stderr).toContain("Add to next.config manually: transpilePackages: ['test-lib']");
    expect(await readFile(config, "utf-8")).toBe(content);
  });

  it("keeps the manual config hint on stderr and in nextSteps under --json", async () => {
    await writeFile(join(consumer, "next.config.js"), "module.exports = withPlugins({ reactStrictMode: true });\n");

    const run = await add(["--json"], { packageArg: "test-lib", emitOutput: true });

    const hint = "Add to next.config manually: transpilePackages: ['test-lib']";
    expect(run.stderr).toContain(hint);
    expect(run.json.nextSteps).toContain(hint);
  });

  it("adds the Vite plugin and installs knarr", async () => {
    const config = join(consumer, "vite.config.ts");
    await writeFile(config, 'import { defineConfig } from "vite";\nexport default defineConfig({\n  plugins: [],\n});\n');
    await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Added knarr plugin to vite.config.ts");
    expect(run.stdout).toContain("Installed knarr@0.0.0-dev");
    expect(await readFile(config, "utf-8")).toContain("knarr()");
  });

  it("leaves vite.config untouched and prints the manual steps when installing knarr fails", async () => {
    const config = join(consumer, "vite.config.ts");
    const content = "export default {\n  plugins: [],\n};\n";
    await writeFile(config, content);
    await installFakeNpm(1);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stderr).toContain("Install failed. Run manually: npm install -D knarr@0.0.0-dev");
    expect(run.stderr).toContain('import knarr from "knarr/vite"');
    expect(await readFile(config, "utf-8")).toBe(content);
  });

  it("skips installing knarr when the consumer already has this version", async () => {
    await writeFile(join(consumer, "vite.config.ts"), "export default {\n  plugins: [],\n};\n");
    const manifest = await readJson(join(consumer, "package.json"));
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({ ...manifest, devDependencies: { knarr: "0.0.0-dev" } }, null, 2)
    );
    await mkdir(join(consumer, "node_modules", "knarr"), { recursive: true });
    await writeFile(
      join(consumer, "node_modules", "knarr", "package.json"),
      JSON.stringify({ name: "knarr", version: "0.0.0-dev" })
    );
    await installFakeNpm(1);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("knarr@0.0.0-dev is already installed");
    expect(run.stderr).not.toContain("Install failed");
  });

  it("prints manual Vite instructions for a dynamic config", async () => {
    const config = join(consumer, "vite.config.ts");
    const content = "export default function config() {\n  return { plugins: [] };\n}\n";
    await writeFile(config, content);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stderr).toContain("Could not edit vite.config.ts (config too complex (dynamic export (function))). Add manually:");
    expect(run.stderr).toContain('import knarr from "knarr/vite"');
    expect(await readFile(config, "utf-8")).toBe(content);
  });

  it("adds the Vite plugin to a Vitest-only config", async () => {
    const config = join(consumer, "vitest.config.ts");
    await writeFile(config, 'import { defineConfig } from "vitest/config";\nexport default defineConfig({\n  plugins: [],\n});\n');
    await installFakeNpm(0);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Added knarr plugin to vitest.config.ts");
    expect(await readFile(config, "utf-8")).toContain("knarr()");
  });

  it.each([
    ["astro.config.mjs", "Astro"],
    ["nuxt.config.ts", "Nuxt"],
  ])("prints the manual Vite plugin edit for %s without rewriting it", async (file, framework) => {
    const config = join(consumer, file);
    const content = "export default defineConfig({});\n";
    await writeFile(config, content);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain(`${framework} runs on Vite`);
    expect(run.stdout).toContain('import knarr from "knarr/vite"');
    expect(run.stdout).toContain("vite: { plugins: [knarr()] }");
    expect(run.stdout).toContain("npm install -D knarr");
    expect(await readFile(config, "utf-8")).toBe(content);
  });

  it.each([
    ["webpack.config.js", "module.exports = {};\n", 'const { KnarrWebpackPlugin } = require("knarr/webpack")'],
    ["webpack.config.mjs", "export default {};\n", 'import { KnarrWebpackPlugin } from "knarr/webpack"'],
    ["rspack.config.ts", "export default {};\n", 'import { KnarrWebpackPlugin } from "knarr/webpack"'],
  ])("prints the webpack plugin edit for %s without rewriting it, until it is there", async (file, content, importLine) => {
    const config = join(consumer, file);
    await writeFile(config, content);

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain(`Add the Knarr plugin to ${file} by hand`);
    expect(run.stdout).toContain(importLine);
    expect(run.stdout).toContain("plugins: [new KnarrWebpackPlugin()]");
    expect(run.stdout).toContain("npm install -D knarr");
    expect(await readFile(config, "utf-8")).toBe(content);

    await writeFile(config, `${importLine};\n${content}`);
    expect((await add([], { packageArg: "test-lib" })).stdout).not.toContain("by hand");
  });

  it("adds an @source line to the Tailwind entry CSS", async () => {
    await mkdir(join(consumer, "src"), { recursive: true });
    const css = join(consumer, "src", "app.css");
    await writeFile(css, '@import "tailwindcss";\n');

    const run = await add([], { packageArg: "test-lib" });

    expect(run.stdout).toContain("Added @source for test-lib to app.css");
    expect(await readFile(css, "utf-8")).toContain("node_modules/test-lib");
  });
});

describe("init", () => {
  it("--yes --role library saves the detected build command and adds npx scripts", async () => {
    await writeLibrary(lib, { extra: { scripts: { build: "tsc" } } });
    await writeFile(join(lib, "package-lock.json"), "{}");

    const run = await runCli(initCommand, ["--yes", "--role", "library"], { cwd: lib, flags: ["--json"] });

    const result = run.json;
    expect(result).toMatchObject({
      packageManager: "npm",
      role: "library",
      buildCmd: "npm run build",
      configUpdated: true,
    });
    expect(result.nextSteps).toEqual(["npm run knarr:publish", "npm run knarr:dev", expect.stringContaining("use")]);
    const pkg = await readJson(join(lib, "package.json"));
    expect(pkg.knarr.buildCmd).toBe("npm run build");
    expect(pkg.scripts["knarr:publish"]).toBe("npx --yes knarr publish");
    expect(pkg.scripts["knarr:dev"]).toBe("npx --yes knarr dev");
    expect(await readFile(join(lib, ".gitignore"), "utf-8")).toContain(".knarr");
    expect((await readJson(join(lib, ".knarr", "state.json"))).role).toBe("library");
  });

  it("asks for a build command for a library without one and uses a declared knarr", async () => {
    await writeLibrary(lib, { extra: { devDependencies: { knarr: "^0.3.0" } } });

    const run = await runCli(initCommand, ["--role", "library"], { cwd: lib, flags: ["--json"], answers: [true, "tsc -p ."] });

    expect(run.prompts).toEqual(["Use npm?", "Build command (e.g. tsc, tsup, rollup -c):"]);
    expect(run.json).toMatchObject({ buildCmd: "tsc -p .", configUpdated: true });
    const pkg = await readJson(join(lib, "package.json"));
    expect(pkg.knarr.buildCmd).toBe("tsc -p .");
    expect(pkg.scripts["knarr:publish"]).toBe("knarr publish");
  });

  it("lets the user pick the library role and skip the build command", async () => {
    const run = await runCli(initCommand, [], { cwd: lib, flags: ["--json"], answers: [true, "library", ""] });

    expect(run.prompts[1]).toBe("How will you use knarr in this project?");
    expect(run.json).toMatchObject({ role: "library", buildCmd: null, configUpdated: false });
    expect((await readJson(join(lib, "package.json"))).knarr).toBeUndefined();
  });

  it("warns that no build command was saved with --yes", async () => {
    const run = await runCli(initCommand, ["--yes", "--role", "library"], { cwd: lib, flags: [] });

    expect(run.stderr).toContain("No build command saved");
  });

  it("sets up a consumer interactively with another package manager and a knarr:add script", async () => {
    const run = await runCli(initCommand, [], { cwd: consumer, flags: ["--json"], answers: [false, "pnpm", "consumer", "my-lib"] });

    expect(run.prompts).toEqual([
      "Use npm?",
      "Select package manager:",
      "How will you use knarr in this project?",
      "Package name to link (leave blank to skip):",
    ]);
    expect(run.json).toMatchObject({ packageManager: "pnpm", role: "consumer", buildCmd: null });
    const pkg = await readJson(join(consumer, "package.json"));
    expect(pkg.scripts["knarr:add"]).toBe("knarr add my-lib");
    expect(pkg.scripts.postinstall).toBeDefined();
    expect(await exists(join(consumer, ".knarr", "restore.cjs"))).toBe(true);
    expect((await readJson(join(consumer, ".knarr", "state.json"))).packageManager).toBe("pnpm");
  });

  it("keeps an existing knarr:add script", async () => {
    await writeConsumer(consumer, { scripts: { "knarr:add": "knarr add kept" } });

    await runCli(initCommand, ["--role", "consumer"], { cwd: consumer, flags: [], answers: [true, "other"] });

    expect((await readJson(join(consumer, "package.json"))).scripts["knarr:add"]).toBe("knarr add kept");
  });

  it("adds the Vite plugin and installs knarr for a Vite consumer", async () => {
    const config = join(consumer, "vite.config.ts");
    await writeFile(config, "export default {\n  plugins: [],\n};\n");
    await installFakeNpm(0);

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer, flags: [] });

    expect(run.stdout).toContain("Detected bundler: Vite (vite.config.ts)");
    expect(run.stdout).toContain("Installed knarr@0.0.0-dev");
    expect(await readFile(config, "utf-8")).toContain("knarr()");
  });

  it("leaves vite.config untouched and prints the manual steps when installing knarr fails", async () => {
    const config = join(consumer, "vite.config.ts");
    const content = "export default {\n  plugins: [],\n};\n";
    await writeFile(config, content);
    await installFakeNpm(1);

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer, flags: [] });

    expect(run.stderr).toContain("Install failed. Run manually: npm install -D knarr@0.0.0-dev");
    expect(run.stdout).toContain('import knarr from "knarr/vite"');
    expect(await readFile(config, "utf-8")).toBe(content);
  });

  it.each([
    ["vite.config.ts", "export default function config() {\n  return {};\n}\n", "plugins: [knarr()]"],
    ["webpack.config.js", "module.exports = {};\n", "Add the Knarr plugin to webpack.config.js by hand"],
    ["astro.config.mjs", "export default {};\n", "vite: { plugins: [knarr()] }"],
  ])("lists the manual edit of %s in the JSON nextSteps", async (file, content, step) => {
    await writeFile(join(consumer, file), content);
    await installFakeNpm(0);

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer });

    expect(run.json.nextSteps).toContainEqual(expect.stringContaining(step));
  });

  it("previews a Vite consumer under --dry-run without writing", async () => {
    const config = join(consumer, "vite.config.ts");
    const content = "export default {\n  plugins: [],\n};\n";
    await writeFile(config, content);
    const pkgBefore = await readFile(join(consumer, "package.json"), "utf-8");

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer, flags: ["--dry-run"] });

    expect(run.stdout).toContain("[dry-run] Would install knarr@0.0.0-dev as devDependency");
    expect(await readFile(config, "utf-8")).toBe(content);
    expect(await readFile(join(consumer, "package.json"), "utf-8")).toBe(pkgBefore);
    expect(await exists(join(consumer, ".knarr"))).toBe(false);
    expect(await exists(join(consumer, ".gitignore"))).toBe(false);
  });

  it.each([
    ["vite.config.ts", "export default function config() {\n  return {};\n}\n", "Could not edit vite.config.ts (config too complex (dynamic export (function))). Add the Vite plugin for automatic dev server restarts"],
    ["vitest.config.ts", "export default function config() {\n  return {};\n}\n", "Detected bundler: Vite (vitest.config.ts)"],
    ["astro.config.mjs", "export default {};\n", "vite: { plugins: [knarr()] }"],
    ["nuxt.config.ts", "export default {};\n", "Nuxt runs on Vite. Add the Knarr plugin to nuxt.config.ts by hand"],
    ["next.config.js", "module.exports = {};\n", "Next.js transpilePackages will be auto-configured"],
    ["webpack.config.js", "module.exports = {};\n", "Add the Knarr plugin to webpack.config.js by hand"],
    ["webpack.config.js", 'require("knarr/webpack");\n', "The Knarr plugin is already in webpack.config.js"],
    ["rspack.config.js", "module.exports = {};\n", "rspack does not watch node_modules"],
    ["turbo.json", "{}", "Detected bundler: Turbopack"],
  ])("explains what to do for %s", async (file, content, message) => {
    await writeFile(join(consumer, file), content);

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer, flags: [] });

    expect(run.stdout).toContain(message);
  });

  it("refuses a Yarn PnP consumer with exit 1", async () => {
    await writeFile(join(consumer, ".pnp.cjs"), "");

    const run = await runCli(initCommand, ["--yes", "--role", "consumer"], { cwd: consumer, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Yarn PnP mode is not compatible with Knarr");
    expect(await exists(join(consumer, ".knarr"))).toBe(false);
  });
});

describe("migrate", () => {
  async function writeYalc(
    packages: string[],
    indent: string | number = 2,
    replaced: Record<string, unknown> = {}
  ): Promise<void> {
    await mkdir(join(consumer, ".yalc"), { recursive: true });
    await writeFile(
      join(consumer, "yalc.lock"),
      JSON.stringify({
        version: "v1",
        packages: Object.fromEntries(
          packages.map((p) => [p, { version: "1.0.0", ...(p in replaced ? { replaced: replaced[p] } : {}) }])
        ),
      })
    );
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify(
        {
          name: "test-app",
          version: "1.0.0",
          dependencies: {
            react: "^18.0.0",
            ...Object.fromEntries(packages.map((p) => [p, `file:.yalc/${p}`])),
          },
          devDependencies: { vitest: "^1.0.0" },
        },
        null,
        indent
      )
    );
  }

  function migrate(flags: string[], options: Parameters<typeof runMigrate>[0], answers: unknown[] = []) {
    return runIn(consumer, flags, () => runMigrate(options), answers);
  }

  it("reports nothing to migrate without yalc", async () => {
    const run = await runCli(migrateCommand, ["--yes"], { cwd: consumer, flags: ["--json"] });

    expect(run.json).toMatchObject({ migrated: false, packages: [], linkedPackages: [] });
  });

  it("keeps yalc files when the user cancels", async () => {
    await writeYalc(["test-lib"]);

    const run = await migrate([], {}, [false]);

    expect(run.value).toMatchObject({ migrated: false, packages: ["test-lib"] });
    expect(await exists(join(consumer, ".yalc"))).toBe(true);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(true);
  });

  it("removes yalc and links the --from source, keeping package.json indentation", async () => {
    await writeYalc(["old-name"], "\t");

    const run = await migrate([], { yes: true, from: lib });

    expect(run.stderr).toContain(`yalc.lock lists old-name, but ${lib} is test-lib; linking test-lib.`);
    expect(run.value).toMatchObject({ migrated: true, packages: ["old-name"], linkedPackages: ["test-lib"] });
    expect(run.stdout).toContain("knarr doctor --fix");
    expect(await linkedContent()).toContain("one");
    expect(await exists(join(consumer, ".yalc"))).toBe(false);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(false);
    const pkgText = await readFile(join(consumer, "package.json"), "utf-8");
    expect(pkgText).toContain('\n\t"name"');
    expect(JSON.parse(pkgText).dependencies).toEqual({ react: "^18.0.0" });
  });

  it("restores the range yalc replaced, in every dependency field", async () => {
    await writeYalc(["test-lib", "other-lib"], 2, { "test-lib": "^1.0.0", "other-lib": "~2.1.0 || latest" });
    const pkg = await readJson(join(consumer, "package.json"));
    pkg.devDependencies["other-lib"] = pkg.dependencies["other-lib"];
    delete pkg.dependencies["other-lib"];
    await writeFile(join(consumer, "package.json"), JSON.stringify(pkg, null, 2));

    await migrate([], { yes: true });

    const after = await readJson(join(consumer, "package.json"));
    expect(after.dependencies).toEqual({ react: "^18.0.0", "test-lib": "^1.0.0" });
    expect(after.devDependencies).toEqual({ vitest: "^1.0.0", "other-lib": "~2.1.0 || latest" });
  });

  it("removes the entry when yalc.lock has no replaced range", async () => {
    await writeYalc(["test-lib"]);

    const run = await migrate([], { yes: true });

    expect(run.stderr).toContain("Not restoring test-lib: yalc.lock records no version range for it.");
    expect((await readJson(join(consumer, "package.json"))).dependencies).toEqual({ react: "^18.0.0" });
  });

  it.each([
    "file:../evil",
    "link:/etc",
    "git+https://example.com/evil.git",
    "https://example.com/evil.tgz",
    "npm:other-lib@1.0.0",
    "github:someone/evil",
    "../../evil",
    "..",
    ".",
    "^1.0.0\n",
    "",
    "x".repeat(300),
    42,
    { range: "^1.0.0" },
  ])("keeps the removal and warns when yalc.lock replaced is %j", async (hostile) => {
    await writeYalc(["test-lib"], 2, { "test-lib": hostile });

    const run = await migrate([], { yes: true });

    expect(run.stderr).toContain("Not restoring test-lib");
    expect((await readJson(join(consumer, "package.json"))).dependencies).toEqual({ react: "^18.0.0" });
  });

  it("removes the node_modules link into .yalc instead of leaving it dangling", async () => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });
    const yalcCopy = join(consumer, ".yalc", "test-lib");
    await mkdir(yalcCopy, { recursive: true });
    await writeFile(join(yalcCopy, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
    const link = join(consumer, "node_modules", "test-lib");
    await symlink(yalcCopy, link, "junction");

    await migrate([], { yes: true });

    expect(await exists(yalcCopy)).toBe(false);
    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes a node_modules link into .yalc written through a symlinked path to the project", async () => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });
    const yalcCopy = join(consumer, ".yalc", "test-lib");
    await mkdir(yalcCopy, { recursive: true });
    await writeFile(join(yalcCopy, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
    const alias = join(await tempDir("adopt-alias"), "project");
    await symlink(consumer, alias, "junction");
    const link = join(consumer, "node_modules", "test-lib");
    await symlink(join(alias, ".yalc", "test-lib"), link, "junction");

    await migrate([], { yes: true });

    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a node_modules link that does not point into .yalc", async () => {
    await writeYalc(["test-lib"]);
    const elsewhere = await tempDir("elsewhere");
    const link = join(consumer, "node_modules", "test-lib");
    await symlink(elsewhere, link, "junction");

    await migrate([], { yes: true });

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await exists(elsewhere)).toBe(true);
  });

  it("plans a dry run without --yes and without a prompt, changing nothing", async () => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });
    const pkgBefore = await readFile(join(consumer, "package.json"), "utf-8");

    const run = await runCli(migrateCommand, [], { cwd: consumer, flags: ["--dry-run", "--json"], answers: [] });

    expect(run.prompts).toEqual([]);
    expect(run.exitCode).toBeUndefined();
    expect(run.json).toMatchObject({ migrated: true, packages: ["test-lib"], dryRun: true });
    expect(await exists(join(consumer, ".yalc"))).toBe(true);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(true);
    expect(await readFile(join(consumer, "package.json"), "utf-8")).toBe(pkgBefore);
  });

  it("drops the backup of a yalc link and warns that the undeclared link can be pruned", async () => {
    await writeYalc(["test-lib"]);
    const yalcCopy = join(consumer, ".yalc", "test-lib");
    await mkdir(yalcCopy, { recursive: true });
    await writeFile(join(yalcCopy, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
    await mkdir(join(consumer, "node_modules"), { recursive: true });
    await symlink(yalcCopy, join(consumer, "node_modules", "test-lib"), "junction");

    const run = await migrate([], { yes: true, from: lib });

    expect(run.stdout + run.stderr).toContain("test-lib isn't in package.json");
    expect(await linkedContent()).toContain("one");
    expect(await exists(join(consumer, ".knarr", "backups", "test-lib"))).toBe(false);
    const state = await readJson(join(consumer, ".knarr", "state.json"));
    expect(state.links["test-lib"].backupExists).toBe(false);
  });

  it("drops the backup of a yalc copy whose replaced range migrate restores", async () => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });
    const installed = join(consumer, "node_modules", "test-lib");
    await mkdir(join(installed, "dist"), { recursive: true });
    await writeFile(join(installed, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
    await writeFile(join(installed, "dist", "index.js"), "YALC");

    await migrate([], { yes: true, from: lib });

    expect((await readJson(join(consumer, "package.json"))).dependencies["test-lib"]).toBe("^1.0.0");
    expect(await exists(join(consumer, ".knarr", "backups", "test-lib"))).toBe(false);
    const state = await readJson(join(consumer, ".knarr", "state.json"));
    expect(state.links["test-lib"].backupExists).toBe(false);
  });

  it("keeps the backup of a registry install that package.json still declares", async () => {
    await writeYalc(["test-lib"]);
    const pkg = await readJson(join(consumer, "package.json"));
    pkg.dependencies["test-lib"] = "^1.0.0";
    await writeFile(join(consumer, "package.json"), JSON.stringify(pkg, null, 2));
    const installed = join(consumer, "node_modules", "test-lib");
    await mkdir(join(installed, "dist"), { recursive: true });
    await writeFile(join(installed, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
    await writeFile(join(installed, "dist", "index.js"), "REGISTRY");

    const run = await migrate([], { yes: true, from: lib });

    expect(run.stdout + run.stderr).not.toContain("isn't in package.json");
    expect(await linkedContent()).toContain("one");
    const removed = await runCli(removeCommand, ["test-lib"], { cwd: consumer, flags: [] });
    expect(removed.exitCode).toBeUndefined();
    expect(await linkedContent()).toBe("REGISTRY");
  });

  it("refuses a pre-flight error before touching yalc, and links it with --no-check", async () => {
    await writeYalc(["test-lib"]);
    await writeFile(
      join(lib, "package.json"),
      JSON.stringify({ name: "test-lib", version: "1.0.0", files: ["dist"], main: "dist/missing.js" }, null, 2)
    );
    const pkgBefore = await readFile(join(consumer, "package.json"), "utf-8");

    const refused = await runCli(migrateCommand, ["--yes", "--from", lib], { cwd: consumer, flags: [] });

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("[MISSING_PATH]");
    expect(await exists(join(consumer, ".yalc"))).toBe(true);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(true);
    expect(await readFile(join(consumer, "package.json"), "utf-8")).toBe(pkgBefore);
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);

    const forced = await runCli(migrateCommand, ["--yes", "--from", lib, "--no-check"], { cwd: consumer, flags: [] });

    expect(forced.exitCode).toBeUndefined();
    expect(await exists(join(consumer, ".yalc"))).toBe(false);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(false);
    expect(await linkedContent()).toContain("one");
  });

  it("plans the link under --dry-run without removing anything", async () => {
    await writeYalc(["test-lib"]);
    const pkgBefore = await readFile(join(consumer, "package.json"), "utf-8");

    const run = await runCli(migrateCommand, ["--yes", "--from", lib], { cwd: consumer, flags: ["--dry-run", "--json"] });

    expect(run.json).toMatchObject({
      migrated: true,
      linkedPackages: [],
      plannedLinks: [`knarr add test-lib --from ${lib}`],
      dryRun: true,
    });
    expect(await exists(join(consumer, ".yalc"))).toBe(true);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(true);
    expect(await readFile(join(consumer, "package.json"), "utf-8")).toBe(pkgBefore);
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("ignores --from for several packages with --yes", async () => {
    await writeYalc(["test-lib", "other-lib"]);

    const run = await migrate([], { yes: true, from: lib });

    expect(run.stderr).toContain("--from is only used for one-package migrations");
    expect(run.value).toMatchObject({ migrated: true, linkedPackages: [] });
    expect(run.stdout).toContain("knarr add other-lib --from <path-to-other-lib>");
  });

  it("asks for each package's source path and links the ones given", async () => {
    await writeYalc(["test-lib", "other-lib"]);

    const run = await migrate([], {}, [true, "", lib]);

    expect(run.prompts).toEqual([
      expect.stringContaining("Migrate from yalc to Knarr?"),
      "Source path for test-lib (leave blank to skip):",
      "Source path for other-lib (leave blank to skip):",
    ]);
    expect(run.stderr).toContain(`yalc.lock lists other-lib, but ${lib} is test-lib; linking test-lib.`);
    expect(run.value?.linkedPackages).toEqual(["test-lib"]);
  });

  it.each(["yalc.lock", "package.json"])("changes nothing when %s cannot be parsed", async (file) => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });
    const manifest = await readFile(join(consumer, "package.json"), "utf-8");
    await writeFile(join(consumer, file), "{corrupt");

    const run = await runCli(migrateCommand, ["--yes", "--from", lib], { cwd: consumer });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(`Could not read ${file}`);
    expect(await exists(join(consumer, ".yalc"))).toBe(true);
    expect(await exists(join(consumer, "yalc.lock"))).toBe(true);
    if (file === "yalc.lock") expect(await readFile(join(consumer, "package.json"), "utf-8")).toBe(manifest);
    expect(await exists(join(consumer, "node_modules", "test-lib"))).toBe(false);
  });

  it("tells you to install the restored dependencies before linking again", async () => {
    await writeYalc(["test-lib"], 2, { "test-lib": "^1.0.0" });

    const run = await migrate([], { yes: true });

    expect(run.stdout).toMatch(/1\. npm install\s+2\. knarr init\s+3\. knarr add test-lib --from/);
  });
});
