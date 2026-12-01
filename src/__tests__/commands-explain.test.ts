import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import explainCommand from "../commands/explain.js";
import { publish } from "../core/publisher.js";
import { breakInstalledCopy, createSandbox, destroySandbox, linkLib, linkLibWithCli, readRegistry, runCli, writeJson, writeRegistry, type Sandbox } from "./helpers/cli.js";

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  await destroySandbox(sb);
});

const installed = () => join(sb.consumer, "node_modules", "test-lib");
const registry = () => readRegistry(sb.home);
const setRegistry = (consumers: Record<string, string[]>) => writeRegistry(sb.home, consumers);

async function explain(pkg?: string) {
  const run = await runCli(explainCommand, pkg ? [pkg] : [], { cwd: sb.consumer });
  expect(run.exitCode).toBeUndefined();
  return run.json;
}

async function explainLib() {
  const json = await explain("test-lib");
  return json.packages[0];
}

describe("knarr explain", () => {
  it("reports no packages in an unlinked project", async () => {
    expect(await explain()).toMatchObject({ stateReliable: true, packages: [] });
    const human = await runCli(explainCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toContain("No linked packages in this project");
  });

  it("explains an in-sync link", async () => {
    await linkLib(sb);
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      name: "test-lib",
      status: "ok",
      summary: "link, store, and node_modules are in sync",
      suggestedAction: "No action needed.",
      linked: true,
      version: "1.0.0",
      sourcePath: sb.lib,
      sourceExists: true,
      packageManager: "npm",
      store: { exists: true, matchesLink: true },
      nodeModules: { exists: true, packageVersion: "1.0.0" },
      backup: { expected: false, exists: false },
      consumers: [{ exists: true, stateReliable: true, hasLink: true }],
      issues: [],
    });
  });

  it("explains a package that was never linked here", async () => {
    await publish(sb.lib);
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "fail",
      linked: false,
      version: "1.0.0",
      summary: "test-lib is not linked in this project",
      suggestedAction: "Run 'knarr add test-lib' or 'knarr use <path>'.",
      store: { exists: true, matchesLink: null },
      issues: ["package is not linked in this project"],
    });
  });

  it("explains a package that is neither linked nor published", async () => {
    const pkg = await explainLib();
    expect(pkg.issues).toEqual(["package is not linked in this project", "package not found in store"]);
    expect(pkg.sourcePath).toBeNull();
  });

  it("suggests an update when the store has newer content", async () => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "v2";');
    await publish(sb.lib);
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "warn",
      store: { matchesLink: false },
      suggestedAction: "Run 'knarr update test-lib'.",
    });
  });

  it("suggests a restore when node_modules lost the package", async () => {
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "fail",
      nodeModules: { exists: false, packageVersion: null },
      issues: ["package is missing from node_modules"],
      suggestedAction: "Run 'knarr restore'.",
    });
  });

  it("fails a copy with deleted or modified files and suggests a restore", async () => {
    await linkLibWithCli(sb);
    await breakInstalledCopy(sb);
    const pkg = await explainLib();
    const issue = "node_modules copy differs from the store: 1 missing (dist/index.js), 1 modified (dist/cli.js)";
    expect(pkg).toMatchObject({
      status: "fail",
      summary: issue,
      issues: [issue],
      suggestedAction: "Run 'knarr restore'.",
    });
  });

  it("fails a copy the package manager replaced and suggests a restore", async () => {
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });
    await mkdir(installed(), { recursive: true });
    await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "1.0.0" });
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "fail",
      summary: "node_modules copy was replaced by the package manager",
      issues: ["node_modules copy was replaced by the package manager"],
      suggestedAction: "Run 'knarr restore'.",
    });
  });

  it("warns when node_modules holds a different version", async () => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), "module.exports = \"newer\";");
    await publish(sb.lib);
    await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.9.0" });
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "warn",
      issues: [
        "store has newer content than the current link",
        "node_modules has v0.9.0 but link expects v1.0.0",
      ],
      suggestedAction: "Run 'knarr update test-lib'.",
    });
  });

  it("treats an unreadable node_modules manifest as an unknown version", async () => {
    await linkLib(sb);
    await writeFile(join(installed(), "package.json"), "{not json");
    const pkg = await explainLib();
    expect(pkg.nodeModules).toMatchObject({ exists: true, packageVersion: null });
    expect(pkg).toMatchObject({
      status: "fail",
      issues: ["node_modules copy differs from the store: 1 modified (package.json)"],
    });
  });

  it("suggests re-publishing when the store entry is gone", async () => {
    await linkLib(sb);
    for (const entry of await readdir(join(sb.home, "store"))) {
      await rm(join(sb.home, "store", entry), { recursive: true, force: true });
    }
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "fail",
      issues: ["store entry missing for test-lib@1.0.0"],
      suggestedAction: `Run 'knarr publish' in ${sb.lib}, then 'knarr restore'.`,
    });
  });

  it("suggests checking the source path when it was deleted", async () => {
    await linkLib(sb);
    await rm(sb.lib, { recursive: true, force: true });
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "warn",
      sourceExists: false,
      issues: [`source directory missing: ${sb.lib}`],
      suggestedAction: "Check the source path or re-run 'knarr use <path>'.",
    });
  });

  it("reports a recorded backup that is missing on disk", async () => {
    await mkdir(installed(), { recursive: true });
    await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
    await linkLib(sb);
    expect((await explainLib()).backup).toMatchObject({ expected: true, exists: true });

    await rm(join(sb.consumer, ".knarr", "backups"), { recursive: true, force: true });
    const pkg = await explainLib();
    expect(pkg.backup).toMatchObject({ expected: true, exists: false });
    expect(pkg.issues).toEqual(["backup is recorded but missing on disk"]);
    expect(pkg.status).toBe("warn");
  });

  it("suggests re-adding when the project is not registered for pushes", async () => {
    await linkLib(sb);
    await setRegistry({});
    const pkg = await explainLib();
    expect(pkg).toMatchObject({
      status: "warn",
      consumers: [],
      issues: ["current project is not registered for pushes"],
      suggestedAction: "Run 'knarr add test-lib' again to refresh registration.",
    });
  });

  it("reads a registry left in the legacy flat form", async () => {
    await linkLib(sb);
    const registered = (await registry())["test-lib"] ?? [];
    await writeJson(join(sb.home, "consumers.json"), { "test-lib": registered });

    const pkg = await explainLib();

    expect(pkg.issues).not.toContain("current project is not registered for pushes");
    expect(pkg.consumers).toHaveLength(1);
  });

  it("counts a registration whose path differs only by case as this project on win32", async () => {
    const originalPlatform = process.platform;
    await linkLib(sb);
    const registered = (await registry())["test-lib"] ?? [];
    expect(registered).toHaveLength(1);
    await setRegistry({ "test-lib": registered.map((p) => p.toUpperCase()) });
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const pkg = await explainLib();
      expect(pkg.issues).not.toContain("current project is not registered for pushes");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  it("describes other registered consumers, including deleted and corrupt ones", async () => {
    await linkLib(sb);
    const gone = join(sb.home, "deleted-app");
    const corrupt = join(sb.home, "corrupt-app");
    await mkdir(join(corrupt, ".knarr"), { recursive: true });
    await writeFile(join(corrupt, ".knarr", "state.json"), "{not json");
    const entries = await registry();
    entries["test-lib"]?.push(gone, corrupt);
    await setRegistry(entries);

    const pkg = await explainLib();
    expect(pkg.consumers).toEqual([
      expect.objectContaining({ exists: true, stateReliable: true, hasLink: true }),
      { path: gone, exists: false, stateReliable: null, hasLink: null },
      { path: corrupt, exists: true, stateReliable: false, hasLink: null },
    ]);
  });

  it("refuses to guess from corrupt consumer state", async () => {
    await linkLib(sb);
    await writeFile(join(sb.consumer, ".knarr", "state.json"), "{not json");

    expect(await explain()).toMatchObject({ stateReliable: false, packages: [] });
    const pkg = await explainLib();
    expect(pkg.issues).toContain("consumer state is corrupt or unreadable");
    expect(pkg.suggestedAction).toBe("Delete .knarr/state.json and re-run 'knarr add' for each package.");

    const human = await runCli(explainCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stderr).toContain("Consumer state is corrupt or unreadable");
  });

  it("prints a summary of every link and the details of one", async () => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "v2";');
    await publish(sb.lib);

    const summary = await runCli(explainCommand, [], { cwd: sb.consumer, flags: [] });
    expect(summary.stdout).toMatch(/!.*test-lib.*@1\.0\.0/);
    expect(summary.stdout).toContain("store has newer content than the current link");
    expect(summary.stdout).toContain("knarr explain <package>");

    const detail = await runCli(explainCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });
    expect(detail.stdout).toContain("WARN");
    expect(detail.stdout).toContain("Content hash: differs from link");
    expect(detail.stdout).toContain("Backup: not recorded");
    expect(detail.stdout).toContain("Suggested action: Run 'knarr update test-lib'.");

    await rm(installed(), { recursive: true, force: true });
    const failing = await runCli(explainCommand, [], { cwd: sb.consumer, flags: [] });
    expect(failing.stdout).toMatch(/FAIL.*test-lib/);
    const failingDetail = await runCli(explainCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });
    expect(failingDetail.stdout).toMatch(/FAIL.*test-lib/);
    expect(failingDetail.stdout).toContain("(missing)");
  });

  it("prints details for a healthy link and for an unknown package", async () => {
    await linkLib(sb);
    const ok = await runCli(explainCommand, ["test-lib"], { cwd: sb.consumer, flags: [] });
    expect(ok.stdout).toMatch(/OK.*test-lib/);
    expect(ok.stdout).toContain("Content hash: matches link");

    const summary = await runCli(explainCommand, [], { cwd: sb.consumer, flags: [] });
    expect(summary.stdout).toMatch(/OK.*test-lib/);

    const unknown = await runCli(explainCommand, ["nope"], { cwd: sb.consumer, flags: [] });
    expect(unknown.stdout).toContain("Version: (not linked)");
    expect(unknown.stdout).toContain("Source: (unknown)");
    expect(unknown.stdout).toContain("Store: (missing)");
  });
});
