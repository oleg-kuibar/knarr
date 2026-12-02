import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "../utils/fs.js";
import { publish } from "../core/publisher.js";
import { inject } from "../core/injector.js";
import { findStoreEntry, getStoreEntry, listStoreEntries, removeStoreEntry } from "../core/store.js";
import { getStoreEntryPath } from "../utils/paths.js";
import { initFlags } from "../utils/logger.js";
import { createSandbox, destroySandbox, writeLibrary, type Sandbox } from "./helpers/cli.js";

const hooks = vi.hoisted(() => ({
  copy: null as null | ((copyFiles: () => Promise<unknown>) => Promise<void>),
  removeDir: null as null | (() => void),
}));

vi.mock("../utils/fs.js", async (importActual) => {
  const actual = await importActual<typeof import("../utils/fs.js")>();
  return {
    ...actual,
    incrementalCopy: async (...args: Parameters<typeof actual.incrementalCopy>) => {
      const hook = hooks.copy;
      let result = { copied: 0, removed: 0, skipped: 0 };
      const copyFiles = async () => {
        result = await actual.incrementalCopy(...args);
      };
      if (hook) await hook(copyFiles);
      else await copyFiles();
      return result;
    },
    removeDir: async (dir: string) => {
      hooks.removeDir?.();
      return actual.removeDir(dir);
    },
  };
});

let sandbox: Sandbox;
const originalArgv = process.argv;

function setArgs(...flags: string[]): void {
  process.argv = [...originalArgv.slice(0, 2), ...flags];
  initFlags();
}

beforeEach(async () => {
  sandbox = await createSandbox();
});

afterEach(async () => {
  hooks.copy = null;
  hooks.removeDir = null;
  setArgs();
  process.argv = originalArgv;
  await destroySandbox(sandbox);
});

async function publishBuild(content: string, version = "1.0.0"): Promise<void> {
  await writeLibrary(sandbox.lib, { version, content });
  await publish(sandbox.lib);
}

async function storeEntry() {
  const entry = await getStoreEntry("test-lib", "1.0.0");
  if (!entry) throw new Error("test-lib@1.0.0 is not in the store");
  return entry;
}

function installed(): Promise<string> {
  return readFile(join(sandbox.consumer, "node_modules", "test-lib", "dist", "index.js"), "utf-8");
}

describe("inject while another process replaces the build", () => {
  it("copies the new build and reports it", async () => {
    await publishBuild("one");
    hooks.copy = async (copyFiles) => {
      hooks.copy = null;
      await copyFiles();
      await publishBuild("two");
    };

    const result = await inject(await storeEntry(), sandbox.consumer, "npm");

    expect(await installed()).toContain("two");
    expect(result.entry.meta).toEqual((await storeEntry()).meta);
  });

  it("starts over when the replaced build disappears during the copy", async () => {
    await publishBuild("one");
    hooks.copy = async () => {
      hooks.copy = null;
      await publishBuild("two");
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    };

    await inject(await storeEntry(), sandbox.consumer, "npm");

    expect(await installed()).toContain("two");
  });

  it("reports a copy that fails for another reason", async () => {
    await publishBuild("one");
    hooks.copy = async () => {
      throw new Error("disk full");
    };

    await expect(inject(await storeEntry(), sandbox.consumer, "npm")).rejects.toThrow("disk full");
  });

  it("gives up when the build never stops changing", async () => {
    await publishBuild("0");
    let build = 0;
    hooks.copy = async (copyFiles) => {
      await copyFiles();
      await publishBuild(String(++build));
    };

    await expect(inject(await storeEntry(), sandbox.consumer, "npm")).rejects.toThrow("kept changing in the store");
  });

  it("reports an entry that was removed", async () => {
    await publishBuild("one");
    const entry = await storeEntry();
    await removeStoreEntry("test-lib", "1.0.0");

    await expect(inject(entry, sandbox.consumer, "npm")).rejects.toThrow("no longer in the store");
  });
});

describe("removeStoreEntry", () => {
  it("leaves no half entry when it is killed partway", async () => {
    await publishBuild("one");
    hooks.removeDir = () => {
      throw new Error("killed");
    };

    await expect(removeStoreEntry("test-lib", "1.0.0")).rejects.toThrow("killed");

    expect(await exists(getStoreEntryPath("test-lib", "1.0.0"))).toBe(false);
    expect(await listStoreEntries()).toEqual([]);
  });
});

describe("findStoreEntry", () => {
  it("returns the version published last, also when that build was unchanged", async () => {
    await publishBuild("one", "1.0.0");
    await publishBuild("two", "2.0.0");
    const { publishedAt } = (await storeEntry()).meta;
    await publishBuild("one", "1.0.0");

    expect((await findStoreEntry("test-lib"))?.version).toBe("1.0.0");
    expect((await storeEntry()).meta.publishedAt).toBe(publishedAt);
  });

  it("does not count an unchanged publish under --dry-run", async () => {
    await publishBuild("one", "1.0.0");
    const before = await storeEntry();
    setArgs("--dry-run");
    await publishBuild("one", "1.0.0");

    expect(await storeEntry()).toEqual(before);
  });
});
