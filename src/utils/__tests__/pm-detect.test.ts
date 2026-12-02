import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  denoIgnoresNodeModules,
  detectPackageManager,
  detectPackageManagerInfo,
  detectYarnNodeLinker,
  detectYarnPnpmStoreFolder,
  hasYarnPnpMarkers,
  hasYarnPnpManifest,
  hasYarnrcYml,
  isYarnPnpProject,
} from "../pm-detect.js";

describe("detectPackageManager", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("detects npm from package-lock.json", async () => {
    await writeFile(join(tempDir, "package-lock.json"), "{}");
    expect(await detectPackageManager(tempDir)).toBe("npm");
  });

  it("detects npm from npm-shrinkwrap.json", async () => {
    await writeFile(join(tempDir, "npm-shrinkwrap.json"), "{}");
    expect(await detectPackageManager(tempDir)).toBe("npm");
  });

  it("detects pnpm from pnpm-lock.yaml", async () => {
    await writeFile(join(tempDir, "pnpm-lock.yaml"), "");
    expect(await detectPackageManager(tempDir)).toBe("pnpm");
  });

  it("detects yarn from yarn.lock", async () => {
    await writeFile(join(tempDir, "yarn.lock"), "");
    expect(await detectPackageManager(tempDir)).toBe("yarn");
  });

  it("detects bun from bun.lockb", async () => {
    await writeFile(join(tempDir, "bun.lockb"), "");
    expect(await detectPackageManager(tempDir)).toBe("bun");
  });

  it("prefers packageManager fields over lockfiles", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@1.22.22" })
    );
    await writeFile(join(tempDir, "pnpm-lock.yaml"), "");
    expect(await detectPackageManager(tempDir)).toBe("yarn");
  });

  it("detects packageManager fields without versions", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "pnpm" })
    );
    expect(await detectPackageManager(tempDir)).toBe("pnpm");
  });

  it("reports packageManager field detection details", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@4.6.0" })
    );
    await expect(detectPackageManagerInfo(tempDir)).resolves.toEqual({
      packageManager: "yarn",
      source: "packageManager",
      dir: tempDir,
      file: join(tempDir, "package.json"),
    });
  });

  it("reports lockfile detection details", async () => {
    await writeFile(join(tempDir, "bun.lock"), "");
    await expect(detectPackageManagerInfo(tempDir)).resolves.toEqual({
      packageManager: "bun",
      source: "lockfile",
      dir: tempDir,
      file: join(tempDir, "bun.lock"),
    });
  });

  it("detects yarn from .yarnrc.yml without a lockfile", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    await expect(detectPackageManagerInfo(tempDir)).resolves.toEqual({
      packageManager: "yarn",
      source: "yarnArtifact",
      dir: tempDir,
      file: join(tempDir, ".yarnrc.yml"),
    });
  });

  it("detects yarn from PnP manifests without a lockfile", async () => {
    await writeFile(join(tempDir, ".pnp.cjs"), "");
    await expect(detectPackageManagerInfo(tempDir)).resolves.toEqual({
      packageManager: "yarn",
      source: "yarnArtifact",
      dir: tempDir,
      file: join(tempDir, ".pnp.cjs"),
    });
  });

  it("prefers local lockfiles over yarn artifacts in the same directory", async () => {
    await writeFile(join(tempDir, "package-lock.json"), "{}");
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    await expect(detectPackageManagerInfo(tempDir)).resolves.toMatchObject({
      packageManager: "npm",
      source: "lockfile",
      file: join(tempDir, "package-lock.json"),
    });
  });

  it("reports default detection details", async () => {
    await expect(detectPackageManagerInfo(tempDir)).resolves.toEqual({
      packageManager: "npm",
      source: "default",
      dir: tempDir,
    });
  });

  it("defaults to npm when no lockfile", async () => {
    expect(await detectPackageManager(tempDir)).toBe("npm");
  });

  it("prefers pnpm over npm when both exist", async () => {
    await writeFile(join(tempDir, "pnpm-lock.yaml"), "");
    await writeFile(join(tempDir, "package-lock.json"), "{}");
    expect(await detectPackageManager(tempDir)).toBe("pnpm");
  });

  it("walks up to find lockfile in parent (monorepo)", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, "pnpm-lock.yaml"), "");
    expect(await detectPackageManager(nested)).toBe("pnpm");
  });

  it("closest lockfile wins over parent", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, "pnpm-lock.yaml"), "");
    await writeFile(join(nested, "package-lock.json"), "{}");
    expect(await detectPackageManager(nested)).toBe("npm");
  });
});

describe("detectYarnNodeLinker", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns 'pnpm' when nodeLinker is pnpm", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    expect(await detectYarnNodeLinker(tempDir)).toBe("pnpm");
  });

  it("returns 'node-modules' when nodeLinker is node-modules", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: node-modules\n");
    expect(await detectYarnNodeLinker(tempDir)).toBe("node-modules");
  });

  it("returns 'pnp' when nodeLinker is pnp", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnp\n");
    expect(await detectYarnNodeLinker(tempDir)).toBe("pnp");
  });

  it("returns null when .yarnrc.yml is missing", async () => {
    expect(await detectYarnNodeLinker(tempDir)).toBeNull();
  });

  it("returns null when .yarnrc.yml has no nodeLinker key", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "yarnPath: .yarn/releases/yarn-4.0.0.cjs\n");
    expect(await detectYarnNodeLinker(tempDir)).toBeNull();
  });

  it("handles comments and extra whitespace", async () => {
    const content = [
      "# Some comment",
      "  ",
      "yarnPath: .yarn/releases/yarn-4.0.0.cjs",
      "# nodeLinker: pnp",
      "nodeLinker:   pnpm  ",
      "",
    ].join("\n");
    await writeFile(join(tempDir, ".yarnrc.yml"), content);
    expect(await detectYarnNodeLinker(tempDir)).toBe("pnpm");
  });

  it("handles quoted values", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), 'nodeLinker: "node-modules"\n');
    expect(await detectYarnNodeLinker(tempDir)).toBe("node-modules");
  });

  it("handles inline comments after nodeLinker values", async () => {
    await writeFile(
      join(tempDir, ".yarnrc.yml"),
      'nodeLinker: "node-modules" # required for knarr\n'
    );
    expect(await detectYarnNodeLinker(tempDir)).toBe("node-modules");
  });

  it("walks up to find .yarnrc.yml in parent", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    expect(await detectYarnNodeLinker(nested)).toBe("pnpm");
  });

  it("walks past child .yarnrc.yml files without nodeLinker", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: node-modules\n");
    await writeFile(join(nested, ".yarnrc.yml"), "yarnPath: .yarn/releases/yarn-4.0.0.cjs\n");
    expect(await detectYarnNodeLinker(nested)).toBe("node-modules");
  });
});

describe("detectYarnPnpmStoreFolder", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns pnpmStoreFolder from .yarnrc.yml", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), 'pnpmStoreFolder: ".cache/.store" # yarn pnpm linker\n');
    expect(await detectYarnPnpmStoreFolder(tempDir)).toBe(".cache/.store");
  });

  it("walks up to find pnpmStoreFolder in parent", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, ".yarnrc.yml"), "pnpmStoreFolder: .cache/.store\n");
    expect(await detectYarnPnpmStoreFolder(nested)).toBe(".cache/.store");
  });

  it("returns null when pnpmStoreFolder is absent", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    expect(await detectYarnPnpmStoreFolder(tempDir)).toBeNull();
  });
});

describe("hasYarnrcYml", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns true when .yarnrc.yml exists", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "");
    expect(await hasYarnrcYml(tempDir)).toBe(true);
  });

  it("returns false when .yarnrc.yml is missing", async () => {
    expect(await hasYarnrcYml(tempDir)).toBe(false);
  });

  it("walks up to find .yarnrc.yml in parent", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, ".yarnrc.yml"), "");
    expect(await hasYarnrcYml(nested)).toBe(true);
  });
});

describe("hasYarnPnpManifest", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns true when a PnP manifest exists", async () => {
    await writeFile(join(tempDir, ".pnp.cjs"), "");
    expect(await hasYarnPnpManifest(tempDir)).toBe(true);
  });

  it("walks up to find a PnP manifest in parent", async () => {
    const nested = join(tempDir, "packages", "app");
    await mkdir(nested, { recursive: true });
    await writeFile(join(tempDir, ".pnp.loader.mjs"), "");
    expect(await hasYarnPnpManifest(nested)).toBe(true);
  });

  it("returns false when PnP manifests are missing", async () => {
    expect(await hasYarnPnpManifest(tempDir)).toBe(false);
  });
});

describe("hasYarnPnpMarkers", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns true for PnP manifests", async () => {
    await writeFile(join(tempDir, ".pnp.cjs"), "");
    expect(await hasYarnPnpMarkers(tempDir)).toBe(true);
  });

  it("returns true for explicit pnp nodeLinker", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnp\n");
    expect(await hasYarnPnpMarkers(tempDir)).toBe(true);
  });

  it("returns false for yarn pnpm-linker", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    expect(await hasYarnPnpMarkers(tempDir)).toBe(false);
  });
});

describe("isYarnPnpProject", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("returns true when nodeLinker is pnp", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnp\n");
    expect(await isYarnPnpProject(tempDir)).toBe(true);
  });

  it("returns false when nodeLinker is node-modules", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: node-modules\n");
    expect(await isYarnPnpProject(tempDir)).toBe(false);
  });

  it("returns false when nodeLinker is pnpm", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "nodeLinker: pnpm\n");
    expect(await isYarnPnpProject(tempDir)).toBe(false);
  });

  it("returns true when .yarnrc.yml omits nodeLinker", async () => {
    await writeFile(join(tempDir, ".yarnrc.yml"), "yarnPath: .yarn/releases/yarn-4.0.0.cjs\n");
    expect(await isYarnPnpProject(tempDir)).toBe(true);
  });

  it("returns true when a PnP manifest exists without .yarnrc.yml", async () => {
    await writeFile(join(tempDir, ".pnp.cjs"), "");
    expect(await isYarnPnpProject(tempDir)).toBe(true);
  });

  it("returns true for modern Yarn packageManager fields", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@4.6.0" })
    );
    expect(await isYarnPnpProject(tempDir)).toBe(true);
  });

  it("returns true for Yarn Corepack channels", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@stable" })
    );
    expect(await isYarnPnpProject(tempDir)).toBe(true);
  });

  it("returns false for Yarn Classic packageManager fields", async () => {
    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ packageManager: "yarn@1.22.22" })
    );
    expect(await isYarnPnpProject(tempDir)).toBe(false);
  });
});

describe("denoIgnoresNodeModules", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    ["deno.json", '{ "nodeModulesDir": "auto" }', true, 'deno.json sets "nodeModulesDir": "auto"'],
    ["deno.json", '{ "nodeModulesDir": "none" }', true, 'deno.json sets "nodeModulesDir": "none"'],
    ["deno.json", '{ "nodeModulesDir": "manual" }', true, null],
    ["deno.jsonc", '{\n  // npm packages\n  "imports": {}\n}', true, null],
    ["deno.jsonc", '{ "imports": {} }', false, 'deno.jsonc has no "nodeModulesDir" and there is no package.json, so Deno uses "none"'],
    ["deno.json", '{ "nodeModulesDir": "manual" }', false, null],
    ["deno.jsonc", '{\n  // "nodeModulesDir": "auto",\n  "imports": {}\n}', true, null],
    ["deno.jsonc", '{\n  // "nodeModulesDir": "auto",\n  "nodeModulesDir": "manual",\n}', true, null],
    ["deno.jsonc", '{ /* "nodeModulesDir": "none" */ "nodeModulesDir": "manual" }', true, null],
    ["deno.jsonc", '{ "tasks": { "x": "echo \\"nodeModulesDir\\": \\"auto\\"" }, }', true, null],
    ["deno.json", '{ "compilerOptions": { "nodeModulesDir": "auto" }, "nodeModulesDir": "manual" }', true, null],
    ["deno.json", '{ "nodeModulesDir": false }', true, 'deno.json sets "nodeModulesDir": false'],
    ["deno.json", '{ "nodeModulesDir": true }', false, 'deno.json sets "nodeModulesDir": true'],
    ["deno.json", '﻿{ "nodeModulesDir": "auto" }', true, 'deno.json sets "nodeModulesDir": "auto"'],
    ["deno.json", '{ not json', false, null],
  ])("%s %j with package.json %s gives %s", async (file, content, hasPackageJson, expected) => {
    await writeFile(join(tempDir, file), content);
    if (hasPackageJson) await writeFile(join(tempDir, "package.json"), "{}");
    expect(await denoIgnoresNodeModules(tempDir)).toBe(expected);
  });

  it("reads the setting from the workspace root over a member's own config", async () => {
    const app = join(tempDir, "app");
    await mkdir(app);
    await writeFile(join(tempDir, "deno.json"), '{ "workspace": ["./app"], "nodeModulesDir": "auto" }');
    await writeFile(join(app, "deno.json"), "{}");
    await writeFile(join(app, "package.json"), "{}");
    expect(await denoIgnoresNodeModules(app)).toBe(`${join("..", "deno.json")} sets "nodeModulesDir": "auto"`);
  });

  it("finds the nearest config in a parent directory", async () => {
    const app = join(tempDir, "app");
    await mkdir(app);
    await writeFile(join(tempDir, "deno.jsonc"), '{ "nodeModulesDir": "none" }');
    await writeFile(join(app, "package.json"), "{}");
    expect(await denoIgnoresNodeModules(app)).toBe(`${join("..", "deno.jsonc")} sets "nodeModulesDir": "none"`);
  });

  it("says nothing without a Deno config", async () => {
    expect(await denoIgnoresNodeModules(tempDir)).toBeNull();
  });
});
