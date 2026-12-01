import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type ViteDevServer } from "vite";
import knarrPlugin from "../vite-plugin.js";
import { normalizePath } from "../utils/paths.js";
import { writeConsumerState } from "./helpers/consumer-state.js";

let root: string;
let server: ViteDevServer | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "KNARR-vite-real-")));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function writeLib(dir: string, body: string): Promise<void> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "rp-lib", version: "1.0.0", type: "module", main: "dist/index.js" }));
  await writeFile(join(dir, "dist", "index.js"), body);
}

async function startVite(): Promise<ViteDevServer> {
  await writeConsumerState(root, ["rp-lib"]);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "main.js"), 'import { value } from "rp-lib";\nconsole.log(value);\n');
  server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, ws: false },
    plugins: [knarrPlugin()],
  });
  return server;
}

async function libImportUrl(vite: ViteDevServer): Promise<string> {
  const result = await vite.transformRequest("/src/main.js");
  const match = /from\s+"([^"]*rp-lib[^"]*)"/.exec(result?.code ?? "");
  return match?.[1] ?? "";
}

describe.each([
  ["npm", false],
  ["pnpm", true],
])("knarr vite plugin on a real dev server (%s layout)", (_layout, virtualStore) => {
  it("gives importers a fresh URL for the linked package after a push", async () => {
    const linkPath = join(root, "node_modules", "rp-lib");
    const realDir = virtualStore ? join(root, "node_modules", ".pnpm", "rp-lib@1.0.0", "node_modules", "rp-lib") : linkPath;
    await writeLib(realDir, "export const value = 1;\n");
    if (virtualStore) await symlink(realDir, linkPath, "junction");

    const vite = await startVite();
    const before = await libImportUrl(vite);
    expect(before).toContain("rp-lib");

    await writeLib(realDir, "export const value = 2;\n");
    vite.watcher.emit("change", join(linkPath, "dist", "index.js"));
    await writeConsumerState(root, ["rp-lib"], "feedfeed");
    vite.watcher.emit("change", join(root, ".knarr", "state.json"));

    let after = before;
    await vi.waitFor(async () => {
      after = await libImportUrl(vite);
      expect(after).not.toBe(before);
    }, { timeout: 10_000 });
    const served = await vite.transformRequest(after);
    expect(served?.code).toContain("value = 2");
  });
});

describe("knarr vite plugin and the consumer's .knarr directory", () => {
  it("keeps Vite's watcher out of .knarr except state.json, so backups can be replaced", async () => {
    const backup = join(root, ".knarr", "backups", "rp-lib");
    await writeLib(backup, "export const value = 0;\n");
    await writeLib(join(root, "node_modules", "rp-lib"), "export const value = 1;\n");

    const vite = await startVite();
    const watched = () => new Map(Object.entries(vite.watcher.getWatched()).map(([dir, names]) => [normalizePath(dir), names]));
    await vi.waitFor(() => {
      expect(watched().has(normalizePath(join(root, "src")))).toBe(true);
    }, { timeout: 10_000 });

    expect([...watched().keys()].filter((dir) => dir.includes("/.knarr/"))).toEqual([]);
    expect(watched().get(normalizePath(join(root, ".knarr")))).toContain("state.json");
    await rename(backup, join(root, ".knarr", "backups", ".previous-rp-lib"));
  });
});
