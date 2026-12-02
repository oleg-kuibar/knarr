import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { invalidateBundlerCache, resetBundlerDetectionCache } from "../bundler-cache.js";
import { initFlags } from "../logger.js";
import { getMutations, resetMutations } from "../dry-run.js";

let dir: string;
const originalArgv = [...process.argv];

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
  it("clears Next.js and webpack caches but keeps Vite's pre-bundle cache", async () => {
    await project(["next.config.js", "webpack.config.js", "vite.config.ts"], [".next/cache", "node_modules/.cache", "node_modules/.vite"]);
    expect(await invalidateBundlerCache(dir)).toBe(2);
    expect(existsSync(join(dir, ".next/cache"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/.cache"))).toBe(false);
    expect(existsSync(join(dir, "node_modules/.vite"))).toBe(true);
  });

  it("clears the webpack cache next dev keeps under .next/dev and leaves Turbopack's", async () => {
    await project(["next.config.mjs"], [".next/dev/cache/webpack", ".next/dev/cache/turbopack"]);
    expect(await invalidateBundlerCache(dir)).toBe(1);
    expect(existsSync(join(dir, ".next/dev/cache/webpack"))).toBe(false);
    expect(existsSync(join(dir, ".next/dev/cache/turbopack"))).toBe(true);
  });

  it("counts nothing when the bundler has no cache on disk or none is detected", async () => {
    expect(await invalidateBundlerCache(dir)).toBe(0);
    resetBundlerDetectionCache();
    await project(["next.config.mjs"], []);
    expect(await invalidateBundlerCache(dir)).toBe(0);
  });

  it("remembers detected bundlers per consumer until reset", async () => {
    expect(await invalidateBundlerCache(dir)).toBe(0);
    await project(["next.config.js"], [".next/cache"]);
    expect(await invalidateBundlerCache(dir)).toBe(0);
    resetBundlerDetectionCache();
    expect(await invalidateBundlerCache(dir)).toBe(1);
  });

  it("records the invalidation and leaves caches in place under --dry-run", async () => {
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    await project(["next.config.js"], [".next/cache"]);
    expect(await invalidateBundlerCache(dir)).toBe(0);
    expect(existsSync(join(dir, ".next/cache", "entry"))).toBe(true);
    expect(getMutations()).toEqual([{ type: "cache-invalidate", path: join(dir, ".next/cache") }]);
  });

  it("records nothing under --dry-run when no bundler cache exists", async () => {
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    await project(["next.config.js", "webpack.config.js"], []);
    expect(await invalidateBundlerCache(dir)).toBe(0);
    expect(getMutations()).toEqual([]);
  });
});
