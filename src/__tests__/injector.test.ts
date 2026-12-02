import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { publish } from "../core/publisher.js";
import { getStoreEntry } from "../core/store.js";
import {
  backupExisting,
  checkMissingDeps,
  findMissingDependencies,
  copyBackupIntoPlace,
  discardBackup,
  inject,
  removeInjected,
  resolveInjectionTarget,
} from "../core/injector.js";
import type { StoreEntry } from "../types.js";
import { consola } from "../utils/console.js";
import { getMutations, resetMutations } from "../utils/dry-run.js";
import { exists } from "../utils/fs.js";
import { initFlags } from "../utils/logger.js";
import { getConsumerBackupPath } from "../utils/paths.js";
import { canCreateSymlinks } from "./helpers/symlinks.js";

let home: string;
let lib: string;
let consumer: string;
let outside: string;
const originalArgv = process.argv;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "KNARR-inj-home-"));
  lib = await mkdtemp(join(tmpdir(), "KNARR-inj-lib-"));
  consumer = await mkdtemp(join(tmpdir(), "KNARR-inj-app-"));
  outside = await mkdtemp(join(tmpdir(), "KNARR-inj-outside-"));
  process.env.KNARR_HOME = home;
  vi.spyOn(consola, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.argv = originalArgv;
  initFlags();
  resetMutations();
  delete process.env.KNARR_HOME;
  for (const dir of [home, lib, consumer, outside]) {
    await rm(dir, { recursive: true, force: true });
  }
});

function dirLink(target: string, path: string): Promise<void> {
  return symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function writePackage(dir: string, manifest: Record<string, unknown>, content = "installed"): Promise<void> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "dist", "index.js"), content);
}

async function publishLib(manifest: Record<string, unknown> = {}): Promise<StoreEntry> {
  await writePackage(lib, { name: "lib", version: "1.0.0", files: ["dist"], ...manifest }, "linked");
  await publish(lib);
  const entry = await getStoreEntry("lib", "1.0.0");
  if (!entry) throw new Error("lib was not published");
  return entry;
}

async function pnpmConsumer(): Promise<void> {
  await writeFile(join(consumer, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({ name: "app", version: "1.0.0", dependencies: { lib: "1.0.0" } })
  );
}

async function pnpmInstall(entryName: string, storeDir = join(consumer, "node_modules", ".pnpm")): Promise<string> {
  const dir = join(storeDir, entryName, "node_modules", "lib");
  await writePackage(dir, { name: "lib", version: "1.0.0" });
  return dir;
}

const directLink = (): string => join(consumer, "node_modules", "lib");

async function readInjected(dir: string): Promise<string> {
  return readFile(join(dir, "dist", "index.js"), "utf-8");
}

describe("inject into a pnpm virtual store", () => {
  it("finds a peer-suffixed entry and restores the missing node_modules link", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0_react@18.0.0");
    const entry = await publishLib();

    const result = await inject(entry, consumer, "pnpm");

    expect(result.copied).toBeGreaterThan(0);
    expect(await readInjected(installed)).toBe("linked");
    expect((await lstat(directLink())).isSymbolicLink()).toBe(true);
    expect(await realpath(directLink())).toBe(await realpath(installed));
  });

  it("replaces a dangling node_modules link with one to the installed entry", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0");
    await mkdir(join(consumer, "node_modules"), { recursive: true });
    const gone = join(outside, "gone");
    await mkdir(gone);
    await dirLink(gone, directLink());
    await rm(gone, { recursive: true });
    const entry = await publishLib();

    await inject(entry, consumer, "pnpm");

    expect(await realpath(directLink())).toBe(await realpath(installed));
    expect(await readInjected(directLink())).toBe("linked");
  });

  it("refuses when several peer variants match and links nothing", async () => {
    await pnpmConsumer();
    await pnpmInstall("lib@1.0.0_react@17.0.0");
    await pnpmInstall("lib@1.0.0_react@18.0.0");
    const entry = await publishLib();

    await expect(inject(entry, consumer, "pnpm")).rejects.toThrow(
      "multiple pnpm virtual-store entries match"
    );
    expect(await exists(directLink())).toBe(false);
  });

  it("refuses a node_modules link that points outside the virtual store", async () => {
    await pnpmConsumer();
    await pnpmInstall("lib@1.0.0");
    await writePackage(outside, { name: "lib", version: "1.0.0" }, "outside");
    await dirLink(outside, directLink());
    const entry = await publishLib();

    await expect(inject(entry, consumer, "pnpm")).rejects.toThrow(
      "resolves outside a configured pnpm virtual store"
    );
    expect(await readInjected(outside)).toBe("outside");
  });

  it("refuses a linked virtual-store entry that holds a different package", async () => {
    await pnpmConsumer();
    const installed = join(consumer, "node_modules", ".pnpm", "lib@1.0.0", "node_modules", "lib");
    await writePackage(installed, { name: "other", version: "1.0.0" });
    await dirLink(installed, directLink());
    const entry = await publishLib();

    await expect(inject(entry, consumer, "pnpm")).rejects.toThrow('target contains package "other"');
    expect(await readInjected(installed)).toBe("installed");
  });

  it("honors a YAML virtualStoreDir in .modules.yaml", async () => {
    await pnpmConsumer();
    await mkdir(join(consumer, "node_modules"), { recursive: true });
    await writeFile(
      join(consumer, "node_modules", ".modules.yaml"),
      "layoutVersion: 5\nvirtualStoreDir: '../vstore' # moved\n"
    );
    const installed = await pnpmInstall("lib@1.0.0", join(consumer, "vstore"));
    const entry = await publishLib();

    await inject(entry, consumer, "pnpm");

    expect(await readInjected(installed)).toBe("linked");
  });

  it("honors a JSON virtualStoreDir and ignores one outside the consumer", async () => {
    await pnpmConsumer();
    await mkdir(join(consumer, "node_modules"), { recursive: true });
    const modulesYaml = join(consumer, "node_modules", ".modules.yaml");
    await writeFile(modulesYaml, JSON.stringify({ virtualStoreDir: ".custom-store" }));
    const installed = await pnpmInstall("lib@1.0.0", join(consumer, "node_modules", ".custom-store"));

    expect(await resolveInjectionTarget(consumer, "lib", "pnpm", "1.0.0")).toBe(await realpath(installed));

    await pnpmInstall("lib@1.0.0", outside);
    await writeFile(modulesYaml, JSON.stringify({ virtualStoreDir: outside }));
    expect(await resolveInjectionTarget(consumer, "lib", "pnpm", "1.0.0")).toBe(directLink());
    expect(consola.warn).toHaveBeenCalledWith(expect.stringContaining("not installed in the pnpm virtual store"));
  });

  it("injects a nodeLinker: hoisted install in place without a virtual-store warning", async () => {
    await pnpmConsumer();
    await mkdir(join(consumer, "node_modules", ".pnpm"), { recursive: true });
    await writeFile(
      join(consumer, "node_modules", ".modules.yaml"),
      JSON.stringify({ layoutVersion: 5, nodeLinker: "hoisted" })
    );
    await writePackage(directLink(), { name: "lib", version: "1.0.0" });
    const entry = await publishLib();

    await inject(entry, consumer, "pnpm");

    expect(await readInjected(directLink())).toBe("linked");
    expect(consola.warn).not.toHaveBeenCalled();
  });

  it("records the link repair under --dry-run without creating it", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0");
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    resetMutations();

    const target = await resolveInjectionTarget(consumer, "lib", "pnpm", "1.0.0", { repairMissingLink: true });

    expect(target).toBe(await realpath(installed));
    expect(getMutations()).toContainEqual(
      expect.objectContaining({ type: "write", path: directLink(), detail: "pnpm package symlink" })
    );
    expect(await exists(directLink())).toBe(false);
  });
});

describe("backup, restore and removal through a pnpm link", () => {
  it("restores the installed copy behind the link after an inject", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0");
    await dirLink(installed, directLink());
    const entry = await publishLib();

    expect(await backupExisting(consumer, "lib", "pnpm")).toBe(true);
    await inject(entry, consumer, "pnpm");
    expect(await readInjected(directLink())).toBe("linked");

    expect(await copyBackupIntoPlace(consumer, "lib", "pnpm", "1.0.0")).toBe(true);
    await discardBackup(consumer, "lib");

    expect(await readInjected(installed)).toBe("installed");
    expect((await lstat(directLink())).isSymbolicLink()).toBe(true);
    expect(await copyBackupIntoPlace(consumer, "lib", "pnpm", "1.0.0")).toBe(false);
  });

  it("reports no backup when nothing is installed", async () => {
    await pnpmConsumer();

    expect(await backupExisting(consumer, "lib", "pnpm")).toBe(false);
  });

  it("removes the injected entry and the node_modules link", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0");
    await dirLink(installed, directLink());
    const entry = await publishLib();
    await inject(entry, consumer, "pnpm");

    await removeInjected(consumer, "lib", "pnpm", "1.0.0");

    expect(await exists(installed)).toBe(false);
    expect(await exists(directLink())).toBe(false);
  });
});

describe("checkMissingDeps", () => {
  it("counts dependencies visible from the package's virtual-store context", async () => {
    await pnpmConsumer();
    const installed = await pnpmInstall("lib@1.0.0");
    await writePackage(join(installed, "..", "sibling"), { name: "sibling", version: "1.0.0" });
    await dirLink(installed, directLink());
    const entry = await publishLib({
      dependencies: { sibling: "^1.0.0", absent: "^1.0.0" },
      peerDependencies: { optionalPeer: "*", requiredPeer: "*" },
      peerDependenciesMeta: { optionalPeer: { optional: true } },
    });

    expect((await checkMissingDeps(entry, consumer, "pnpm")).sort()).toEqual(["absent", "requiredPeer"]);
    expect((await checkMissingDeps(entry, consumer)).sort()).toEqual(["absent", "requiredPeer", "sibling"]);
  });

  it("ignores a dependency key that carries a version", async () => {
    await pnpmConsumer();
    const entry = await publishLib({
      dependencies: { "react@16.0.0": "*", "@scope/pkg@1.0.0": "*", absent: "^1.0.0" },
    });

    expect(await checkMissingDeps(entry, consumer)).toEqual(["absent"]);
  });

  it("reports each missing dependency with the range the package declares", async () => {
    const entry = await publishLib({
      dependencies: { absent: "^1.2.0" },
      peerDependencies: { requiredPeer: ">=18 <20" },
    });

    expect(await findMissingDependencies(entry, consumer)).toEqual([
      { name: "absent", range: "^1.2.0" },
      { name: "requiredPeer", range: ">=18 <20" },
    ]);
  });

  it.each([
    ["a string", "left-pad"],
    ["an array", ["left-pad"]],
    ["ranges that are not strings", { "left-pad": 1, other: null, nested: { version: "1" } }],
  ])("ignores dependency fields that are %s", async (_case, value) => {
    const entry = await publishLib({ dependencies: value, peerDependencies: value });

    expect(await findMissingDependencies(entry, consumer)).toEqual([]);
  });

  it("reports nothing for a package without dependencies", async () => {
    const entry = await publishLib();

    expect(await checkMissingDeps(entry, consumer, "pnpm")).toEqual([]);
  });

  it("looks from node_modules when the package is not installed yet", async () => {
    await pnpmConsumer();
    const entry = await publishLib({ dependencies: { absent: "^1.0.0" } });

    expect(await checkMissingDeps(entry, consumer, "pnpm")).toEqual(["absent"]);
  });
});

describe("inject into a Bun isolated store", () => {
  async function bunConsumer(): Promise<string> {
    await writeFile(join(consumer, "bun.lock"), "");
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "app", dependencies: { lib: "1.0.0" } }));
    const installed = join(consumer, "node_modules", ".bun", "lib@1.0.0", "node_modules", "lib");
    await writePackage(installed, { name: "lib", version: "1.0.0" });
    return installed;
  }

  it("writes through the node_modules link into .bun", async () => {
    const installed = await bunConsumer();
    await dirLink(installed, directLink());
    const entry = await publishLib();

    await inject(entry, consumer, "bun");

    expect(await readInjected(installed)).toBe("linked");
    expect((await lstat(directLink())).isSymbolicLink()).toBe(true);
  });

  it("replaces a link whose target is gone", async () => {
    const installed = await bunConsumer();
    await dirLink(installed, directLink());
    await rm(installed, { recursive: true });
    const entry = await publishLib();

    await inject(entry, consumer, "bun");

    expect(await readInjected(directLink())).toBe("linked");
  });

  it("refuses a link that leaves .bun", async () => {
    await bunConsumer();
    await writePackage(outside, { name: "lib", version: "1.0.0" }, "outside");
    await dirLink(outside, directLink());
    const entry = await publishLib();

    await expect(inject(entry, consumer, "bun")).rejects.toThrow("Bun target resolves outside");
    expect(await readInjected(outside)).toBe("outside");
  });
});

describe("inject into a Yarn pnpm-linker store", () => {
  async function yarnConsumer(extraRc = ""): Promise<void> {
    await writeFile(join(consumer, "yarn.lock"), "");
    await writeFile(join(consumer, ".yarnrc.yml"), `nodeLinker: pnpm\n${extraRc}`);
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "app", dependencies: { lib: "1.0.0" } }));
  }

  async function yarnInstall(storeDir: string, entryName: string): Promise<string> {
    const dir = join(storeDir, entryName, "package");
    await writePackage(dir, { name: "lib", version: "1.0.0" });
    return dir;
  }

  it("uses a configured pnpmStoreFolder and links the entry", async () => {
    await yarnConsumer("pnpmStoreFolder: custom-store\n");
    const installed = await yarnInstall(join(consumer, "custom-store"), "lib-npm-1.0.0-abc");
    const entry = await publishLib();

    await inject(entry, consumer, "yarn");

    expect(await readInjected(installed)).toBe("linked");
    expect(await realpath(directLink())).toBe(await realpath(installed));
  });

  it("refuses when two store entries hold the same version", async () => {
    await yarnConsumer();
    const store = join(consumer, "node_modules", ".store");
    await yarnInstall(store, "lib-npm-1.0.0-aaa");
    await yarnInstall(store, "lib-npm-1.0.0-bbb");
    const entry = await publishLib();

    await expect(inject(entry, consumer, "yarn")).rejects.toThrow(
      "multiple Yarn pnpm-linker virtual-store entries match"
    );
  });

  it("refuses a node_modules link outside the store and ignores an external store folder", async () => {
    await yarnConsumer(`pnpmStoreFolder: ${JSON.stringify(outside)}\n`);
    await mkdir(join(consumer, "node_modules", ".store"), { recursive: true });
    await writePackage(join(outside, "lib-npm-1.0.0-x", "package"), { name: "lib", version: "1.0.0" }, "outside");
    await dirLink(join(outside, "lib-npm-1.0.0-x", "package"), directLink());
    const entry = await publishLib();

    await expect(inject(entry, consumer, "yarn")).rejects.toThrow(
      "resolves outside a configured Yarn pnpm-linker virtual store"
    );
    expect(await readInjected(join(outside, "lib-npm-1.0.0-x", "package"))).toBe("outside");
  });
});

describe("inject into an npm node_modules link", () => {
  async function npmConsumer(): Promise<void> {
    await writeFile(join(consumer, "package-lock.json"), "{}\n");
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({ name: "app", dependencies: { lib: "file:../lib" } })
    );
    await mkdir(join(consumer, "node_modules"), { recursive: true });
  }

  it("replaces a link to the library source with a copy and leaves the source intact", async () => {
    await npmConsumer();
    await writePackage(outside, { name: "lib", version: "1.0.0" }, "source");
    await mkdir(join(outside, "src"), { recursive: true });
    await writeFile(join(outside, "src", "index.ts"), "export {}");
    await dirLink(outside, directLink());
    const entry = await publishLib();

    expect(await backupExisting(consumer, "lib", "npm")).toBe(true);
    await inject(entry, consumer, "npm");

    expect((await lstat(directLink())).isSymbolicLink()).toBe(false);
    expect(await readInjected(directLink())).toBe("linked");
    expect(await readFile(join(outside, "src", "index.ts"), "utf-8")).toBe("export {}");
    expect(await readFile(join(outside, "dist", "index.js"), "utf-8")).toBe("source");

    await removeInjected(consumer, "lib", "npm");
    expect(await readFile(join(outside, "src", "index.ts"), "utf-8")).toBe("export {}");
  });

  describe.each([
    ["npm install-strategy=linked", join(".store", "lib@1.0.0-hash", "node_modules", "lib")],
    ["Deno", join(".deno", "lib@1.0.0", "node_modules", "lib")],
  ])("that stays inside node_modules (%s)", (_layout, storePath) => {
    async function linkedInstall(name = "lib"): Promise<string> {
      await npmConsumer();
      const installed = join(consumer, "node_modules", storePath);
      await writePackage(installed, { name, version: "1.0.0" });
      await dirLink(installed, directLink());
      return installed;
    }

    it("backs up the files behind the link and restores them", async () => {
      const installed = await linkedInstall();
      const entry = await publishLib({ bin: { lib: "dist/index.js" } });

      expect(await backupExisting(consumer, "lib", "npm")).toBe(true);
      await inject(entry, consumer, "npm");
      expect(await readInjected(installed)).toBe("linked");
      expect((await lstat(directLink())).isSymbolicLink()).toBe(true);

      expect(await copyBackupIntoPlace(consumer, "lib", "npm", "1.0.0")).toBe(true);

      expect((await readdir(installed)).sort()).toEqual(["dist", "package.json"]);
      expect(await readInjected(installed)).toBe("installed");
      expect((await lstat(directLink())).isSymbolicLink()).toBe(true);
    });

    it("refuses to inject over another package", async () => {
      const installed = await linkedInstall("other");
      const entry = await publishLib();

      await expect(inject(entry, consumer, "npm")).rejects.toThrow('contains package "other"');

      expect(await readInjected(installed)).toBe("installed");
    });

    it("does not restore a backup that links to the injected copy itself", async () => {
      const installed = await linkedInstall();
      const entry = await publishLib();
      await inject(entry, consumer, "npm");
      await mkdir(join(consumer, ".knarr", "backups"), { recursive: true });
      await dirLink(installed, getConsumerBackupPath(consumer, "lib"));

      expect(await copyBackupIntoPlace(consumer, "lib", "npm", "1.0.0")).toBe(false);

      expect((await lstat(installed)).isSymbolicLink()).toBe(false);
      expect(await readInjected(directLink())).toBe("linked");
    });
  });

  it("refuses a target whose scope directory links outside node_modules", async () => {
    await npmConsumer();
    await dirLink(outside, join(consumer, "node_modules", "@scope"));
    await writePackage(join(outside, "lib"), { name: "@scope/lib", version: "1.0.0" }, "source");
    await writePackage(lib, { name: "@scope/lib", version: "1.0.0", files: ["dist"] }, "linked");
    await publish(lib);
    const entry = await getStoreEntry("@scope/lib", "1.0.0");
    if (!entry) throw new Error("@scope/lib was not published");

    await expect(inject(entry, consumer, "npm")).rejects.toThrow("is a linked parent directory");

    expect(await readFile(join(outside, "lib", "dist", "index.js"), "utf-8")).toBe("source");
  });

  it("refuses a linked package inside a scope directory that links outside node_modules", async () => {
    await npmConsumer();
    await dirLink(outside, join(consumer, "node_modules", "@scope"));
    await writePackage(join(outside, "real-lib"), { name: "@scope/lib", version: "1.0.0" }, "source");
    await dirLink(join(outside, "real-lib"), join(outside, "lib"));
    await writePackage(lib, { name: "@scope/lib", version: "1.0.0", files: ["dist"] }, "linked");
    await publish(lib);
    const entry = await getStoreEntry("@scope/lib", "1.0.0");
    if (!entry) throw new Error("@scope/lib was not published");

    await expect(inject(entry, consumer, "npm")).rejects.toThrow("is a linked parent directory");

    expect((await lstat(join(outside, "lib"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(outside, "real-lib", "dist", "index.js"), "utf-8")).toBe("source");
  });

  it("replaces a linked directory inside the package instead of writing through it", async () => {
    await npmConsumer();
    const entry = await publishLib();
    await writePackage(outside, { name: "source", version: "1.0.0" }, "source");
    await writePackage(directLink(), { name: "lib", version: "1.0.0" });
    await rm(join(directLink(), "dist"), { recursive: true });
    await dirLink(join(outside, "dist"), join(directLink(), "dist"));

    await inject(entry, consumer, "npm");

    expect(await readFile(join(outside, "dist", "index.js"), "utf-8")).toBe("source");
    expect((await lstat(join(directLink(), "dist"))).isSymbolicLink()).toBe(false);
    expect(await readInjected(directLink())).toBe("linked");
  });

  it("replaces a linked directory whose files already match", async () => {
    await npmConsumer();
    const entry = await publishLib();
    await writePackage(outside, { name: "source", version: "1.0.0" }, "linked");
    await writePackage(directLink(), { name: "lib", version: "1.0.0" });
    await rm(join(directLink(), "dist"), { recursive: true });
    await dirLink(join(outside, "dist"), join(directLink(), "dist"));

    await inject(entry, consumer, "npm");

    expect((await lstat(join(directLink(), "dist"))).isSymbolicLink()).toBe(false);
    expect(await readInjected(directLink())).toBe("linked");
  });

  it.skipIf(!canCreateSymlinks)("replaces a linked file inside the package instead of writing through it", async () => {
    await npmConsumer();
    const entry = await publishLib();
    await writePackage(outside, { name: "source", version: "1.0.0" }, "linked");
    await writePackage(directLink(), { name: "lib", version: "1.0.0" });
    await rm(join(directLink(), "dist", "index.js"));
    await symlink(join(outside, "dist", "index.js"), join(directLink(), "dist", "index.js"));

    await inject(entry, consumer, "npm");

    expect((await lstat(join(directLink(), "dist", "index.js"))).isSymbolicLink()).toBe(false);
    expect(await readInjected(directLink())).toBe("linked");
  });

  it("refuses to remove or restore a package whose scope directory links outside node_modules", async () => {
    await npmConsumer();
    await dirLink(outside, join(consumer, "node_modules", "@scope"));
    await writePackage(join(outside, "lib"), { name: "@scope/lib", version: "1.0.0" }, "source");
    await writePackage(getConsumerBackupPath(consumer, "@scope/lib"), { name: "@scope/lib", version: "1.0.0" }, "backup");

    await expect(removeInjected(consumer, "@scope/lib", "npm")).rejects.toThrow("is a linked parent directory");
    await expect(copyBackupIntoPlace(consumer, "@scope/lib", "npm")).rejects.toThrow("is a linked parent directory");

    expect(await readFile(join(outside, "lib", "dist", "index.js"), "utf-8")).toBe("source");
  });

  it("refuses a backups directory that links outside the project", async () => {
    await npmConsumer();
    await writePackage(directLink(), { name: "lib", version: "1.0.0" });
    await writePackage(join(outside, "lib"), { name: "lib", version: "1.0.0" }, "source");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    await dirLink(outside, join(consumer, ".knarr", "backups"));

    await expect(backupExisting(consumer, "lib", "npm")).rejects.toThrow("outside the project");
    await expect(copyBackupIntoPlace(consumer, "lib", "npm")).rejects.toThrow("outside the project");
    await expect(discardBackup(consumer, "lib")).rejects.toThrow("outside the project");

    expect(await readFile(join(outside, "lib", "dist", "index.js"), "utf-8")).toBe("source");
    expect(await readdir(outside)).toEqual(["lib"]);
  });

  it("reports a dry run over a link as a fresh copy without touching the linked source", async () => {
    await npmConsumer();
    await writePackage(outside, { name: "lib", version: "1.0.0" }, "source");
    await mkdir(join(outside, "src"), { recursive: true });
    await writeFile(join(outside, "src", "index.ts"), "export {}");
    await dirLink(outside, directLink());
    const entry = await publishLib();
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    resetMutations();

    const result = await inject(entry, consumer, "npm");

    const removedOutsideLink = getMutations().filter(
      (m) => m.type === "remove" && m.path.startsWith(directLink()) && m.path !== directLink()
    );
    expect(removedOutsideLink).toEqual([]);
    expect(result.copied).toBeGreaterThan(0);
    expect(result.removed).toBe(0);
    expect(consola.warn).toHaveBeenCalledWith(expect.stringContaining("Knarr would replace the link"));
    expect((await lstat(directLink())).isSymbolicLink()).toBe(true);
    expect(await readFile(join(outside, "src", "index.ts"), "utf-8")).toBe("export {}");
  });

  it("skips bin links when node_modules/.bin leaves node_modules", async () => {
    await npmConsumer();
    await dirLink(outside, join(consumer, "node_modules", ".bin"));
    await mkdir(join(lib, "bin"), { recursive: true });
    await writeFile(join(lib, "bin", "cli.js"), "#!/usr/bin/env node\n");
    const entry = await publishLib({ files: ["dist", "bin"], bin: { "lib-cli": "bin/cli.js" } });

    const result = await inject(entry, consumer, "npm");

    expect(result.binLinkCount).toBe(0);
    expect(await readdir(outside)).toEqual([]);
  });
});
