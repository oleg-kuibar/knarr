import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { invalidateBundlerCache, resetBundlerDetectionCache } from "../bundler-cache.js";
import { consola } from "../console.js";
import { initFlags } from "../logger.js";
import { getMutations, resetMutations } from "../dry-run.js";

let dir: string;
const originalArgv = [...process.argv];

async function depsCache(cacheDir: string, metadata: string): Promise<string> {
  const deps = join(dir, cacheDir);
  await mkdir(deps, { recursive: true });
  await writeFile(join(deps, "_metadata.json"), metadata);
  await writeFile(join(deps, "my-lib.js"), "old");
  return deps;
}

function optimized(...ids: string[]): string {
  return JSON.stringify({ hash: "1", optimized: Object.fromEntries(ids.map((id) => [id, { file: `${id}.js` }])), chunks: {} });
}

async function project(configs: string[], cacheDirs: string[]): Promise<void> {
  for (const config of configs) await writeFile(join(dir, config), "");
  for (const cache of cacheDirs) {
    await mkdir(join(dir, cache), { recursive: true });
    await writeFile(join(dir, cache, "entry"), "cached");
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "KNARR-bundler-cache-"));
  resetBundlerDetectionCache();
});

afterEach(async () => {
  process.argv = [...originalArgv];
  initFlags();
  resetMutations();
  await rm(dir, { recursive: true, force: true });
});

describe("invalidateBundlerCache", () => {
  it("leaves a cache alone when a link takes it outside the project", async () => {
    const outside = await mkdtemp(join(tmpdir(), "KNARR-bundler-outside-"));
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    try {
      await project(["next.config.js"], []);
      await mkdir(join(outside, "cache"));
      await writeFile(join(outside, "cache", "entry"), "precious");
      await symlink(outside, join(dir, ".next"), process.platform === "win32" ? "junction" : "dir");

      expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);

      expect(existsSync(join(outside, "cache", "entry"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(".next"));
    } finally {
      warn.mockRestore();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("clears Next.js and webpack caches but keeps Vite's pre-bundle cache", async () => {
    await project(["next.config.js", "webpack.config.js", "vite.config.ts"], [".next/cache", "node_modules/.cache", "node_modules/.vite"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(2);
    expect(existsSync(join(dir, ".next/cache"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/.cache"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/.vite"))).toBe(true);
  });

  it("clears the webpack cache next dev keeps under .next/dev and leaves Turbopack's", async () => {
    await project(["next.config.mjs"], [".next/dev/cache/webpack", ".next/dev/cache/turbopack"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
    expect(existsSync(join(dir, ".next/dev/cache/webpack"))).toBe(false);
    expect(existsSync(join(dir, ".next/dev/cache/turbopack"))).toBe(true);
  });

  it("clears only rspack's cache in an rspack project", async () => {
    await project(["rspack.config.ts"], ["node_modules/.cache/rspack", "node_modules/.cache/babel-loader"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
    expect(existsSync(join(dir, "node_modules/.cache/rspack"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/.cache/babel-loader"))).toBe(true);
  });

  it("recognises a webpack config in any module format", async () => {
    await project(["webpack.config.mjs"], ["node_modules/.cache"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
  });

  it("counts nothing when the bundler has no cache on disk or none is detected", async () => {
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    resetBundlerDetectionCache();
    await project(["next.config.mjs"], []);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
  });

  it("remembers detected bundlers per consumer until reset", async () => {
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    await project(["next.config.js"], [".next/cache"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    resetBundlerDetectionCache();
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
  });

  it("records the invalidation and leaves caches in place under --dry-run", async () => {
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    await project(["next.config.js"], [".next/cache"]);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    expect(existsSync(join(dir, ".next/cache", "entry"))).toBe(true);
    expect(getMutations()).toEqual([{ type: "cache-invalidate", path: join(dir, ".next/cache") }]);
  });

  it("records nothing under --dry-run when no bundler cache exists", async () => {
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    await project(["next.config.js", "webpack.config.js"], []);
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    expect(getMutations()).toEqual([]);
  });

  it("removes Angular's dev-server pre-bundle that lists the pushed package", async () => {
    const deps = await depsCache(".angular/cache/22.0.0/app/dev-server/vite/deps", optimized("@angular/core", "my-lib"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
    expect(existsSync(deps)).toBe(false);
  });

  it("removes a Vitest deps_ssr pre-bundle that lists a deep import of the pushed package", async () => {
    const deps = await depsCache("node_modules/.vite/vitest/da39a3ee/deps_ssr", optimized("my-lib/sub"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
    expect(existsSync(deps)).toBe(false);
  });

  it("removes Storybook's Vite pre-bundle that lists the pushed package", async () => {
    const deps = await depsCache("node_modules/.cache/storybook/1a2b3c/sb-vite/deps", optimized("my-lib"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(1);
    expect(existsSync(deps)).toBe(false);
  });

  it("finds the package in discovered and chunks entries", async () => {
    const discovered = await depsCache("node_modules/.vite/deps", JSON.stringify({ optimized: {}, discovered: { "my-lib": {} } }));
    const chunks = await depsCache("node_modules/.vite/deps_ssr", JSON.stringify({ chunks: { "my-lib": {} } }));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(2);
    expect(existsSync(discovered)).toBe(false);
    expect(existsSync(chunks)).toBe(false);
  });

  it("keeps pre-bundles that don't list the pushed package", async () => {
    const other = await depsCache("node_modules/.vite/deps", optimized("my-lib-extra", "react", "@scope/my-lib"));
    const angular = await depsCache(".angular/cache/22.0.0/app/dev-server/vite/deps", optimized("rxjs"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    expect(existsSync(join(other, "my-lib.js"))).toBe(true);
    expect(existsSync(join(angular, "my-lib.js"))).toBe(true);
  });

  it("ignores malformed or non-object _metadata.json", async () => {
    const broken = await depsCache("node_modules/.vite/deps", "{ not json");
    const array = await depsCache("node_modules/.vite/deps_ssr", "[\"my-lib\"]");
    const wrongShape = await depsCache("node_modules/.vite/vitest/x/deps", JSON.stringify({ optimized: ["my-lib"], chunks: "my-lib" }));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    for (const deps of [broken, array, wrongShape]) expect(existsSync(join(deps, "my-lib.js"))).toBe(true);
  });

  it("stops scanning past the depth bound", async () => {
    const deep = await depsCache("node_modules/.vite/a/b/c/d/e/f/deps", optimized("my-lib"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    expect(existsSync(deep)).toBe(true);
  });

  it("does not follow a symlinked cache dir out of the consumer", async () => {
    const outside = await mkdtemp(join(tmpdir(), "KNARR-bundler-cache-outside-"));
    try {
      await mkdir(join(outside, "deps"));
      await writeFile(join(outside, "deps", "_metadata.json"), optimized("my-lib"));
      await mkdir(join(dir, "node_modules/.vite"), { recursive: true });
      await symlink(join(outside, "deps"), join(dir, "node_modules/.vite/deps"), "junction");
      await mkdir(join(dir, ".angular"));
      await symlink(outside, join(dir, ".angular/cache"), "junction");
      expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
      expect(existsSync(join(outside, "deps", "_metadata.json"))).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("removes no pre-bundle under --dry-run and records the invalidation", async () => {
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    const deps = await depsCache("node_modules/.vite/vitest/da39a3ee/deps_ssr", optimized("my-lib"));
    expect(await invalidateBundlerCache(dir, "my-lib")).toBe(0);
    expect(existsSync(join(deps, "my-lib.js"))).toBe(true);
    expect(getMutations()).toEqual([{ type: "cache-invalidate", path: deps }]);
  });
});
