import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { consola } from "../utils/console.js";
import { getMutations, resetMutations } from "../utils/dry-run.js";
import { initFlags } from "../utils/logger.js";
import { getStoreEntryPath, getStorePackagePath, getStorePath } from "../utils/paths.js";
import { createWorkspace, workspacePackageDir } from "./helpers/workspace.js";

const moveFailure = vi.hoisted(() => ({ into: null as string | null }));
const copies = vi.hoisted(() => ({ running: 0 }));

vi.mock("../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/fs.js")>();
  return {
    ...actual,
    copyWithCoW: async (src: string, dest: string) => {
      if (src.endsWith("fails-to-copy.js")) throw new Error("ENOSPC: no space left on device");
      copies.running++;
      try {
        await new Promise((done) => setTimeout(done, 20));
        await actual.copyWithCoW(src, dest);
      } finally {
        copies.running--;
      }
    },
    moveDir: async (src: string, dest: string) => {
      if (moveFailure.into !== null && resolve(dest) === resolve(moveFailure.into)) {
        moveFailure.into = null;
        throw new Error("rename blocked");
      }
      return actual.moveDir(src, dest);
    },
  };
});

const { publish } = await import("../core/publisher.js");
const { listHistory } = await import("../core/history.js");
const { getStoreEntry } = await import("../core/store.js");
const { exists } = await import("../utils/fs.js");

let home: string;
let lib: string;
let root: string | null = null;
const originalArgv = process.argv;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "KNARR-pub-home-"));
  lib = await mkdtemp(join(tmpdir(), "KNARR-pub-lib-"));
  process.env.KNARR_HOME = home;
  moveFailure.into = null;
  for (const level of ["info", "warn", "success"] as const) {
    vi.spyOn(consola, level).mockImplementation(() => {});
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.argv = originalArgv;
  initFlags();
  resetMutations();
  delete process.env.KNARR_HOME;
  await rm(home, { recursive: true, force: true });
  await rm(lib, { recursive: true, force: true });
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

async function writeLib(manifest: Record<string, unknown>, content = "one"): Promise<void> {
  await mkdir(join(lib, "dist"), { recursive: true });
  await writeFile(join(lib, "dist", "index.js"), content);
  await writeFile(join(lib, "package.json"), JSON.stringify(manifest));
}

const libManifest = { name: "lib", version: "1.0.0", files: ["dist"] };

async function storedFile(rel: string): Promise<string> {
  return readFile(join(getStoreEntryPath("lib", "1.0.0"), "package", rel), "utf-8");
}

describe("publish store swap", () => {
  it("keeps the previous build when moving the new build into place fails", async () => {
    await writeLib(libManifest, "one");
    await publish(lib);
    await writeFile(join(lib, "dist", "index.js"), "two");
    moveFailure.into = getStoreEntryPath("lib", "1.0.0");

    await expect(publish(lib)).rejects.toThrow("rename blocked");

    expect(await storedFile("dist/index.js")).toBe("one");
    expect(await listHistory("lib", "1.0.0")).toEqual([]);
    expect((await readdir(join(home, "store"))).filter((n) => n !== "lib@1.0.0")).toEqual([]);
  });

  it("publishes again after a failed swap", async () => {
    await writeLib(libManifest, "one");
    await publish(lib);
    await writeFile(join(lib, "dist", "index.js"), "two");
    moveFailure.into = getStoreEntryPath("lib", "1.0.0");
    await expect(publish(lib)).rejects.toThrow("rename blocked");

    const result = await publish(lib);

    expect(result.unchanged).toBe(false);
    expect(await storedFile("dist/index.js")).toBe("two");
    expect(await listHistory("lib", "1.0.0")).toHaveLength(1);
  });
});

describe("publish manifest checks", () => {
  it("rejects a history limit that is not a whole number and writes nothing", async () => {
    await writeLib(libManifest);

    await expect(publish(lib, { historyLimit: Number.NaN })).rejects.toThrow("historyLimit must be");

    expect(await exists(getStoreEntryPath("lib", "1.0.0"))).toBe(false);
  });

  it("records an absolute source path for a relative directory", async () => {
    await writeLib(libManifest);

    await publish(relative(process.cwd(), lib));

    expect((await getStoreEntry("lib", "1.0.0"))?.meta.sourcePath).toBe(lib);
  });

  it("reports a failed file copy and leaves nothing in the store", async () => {
    await writeLib(libManifest);
    await writeFile(join(lib, "dist", "fails-to-copy.js"), "x");

    await expect(publish(lib)).rejects.toThrow("ENOSPC");

    expect(copies.running).toBe(0);
    expect(await readdir(getStorePath())).toEqual([]);
  });

  it("rejects a version the store would take for a temporary directory", async () => {
    await writeLib({ ...libManifest, version: "1.0.0-beta.old-1700000000000" });

    await expect(publish(lib)).rejects.toThrow("temporary directory");
  });

  it("rejects a manifest without a name or version", async () => {
    await writeLib({ version: "1.0.0" });
    await expect(publish(lib)).rejects.toThrow("package.json missing 'name' field");

    await writeLib({ name: "lib" });
    await expect(publish(lib)).rejects.toThrow("package.json missing 'version' field");
  });

  it("refuses a private package unless allowed", async () => {
    await writeLib({ ...libManifest, private: true });

    await expect(publish(lib)).rejects.toThrow('Package "lib" is private');
    expect((await publish(lib, { allowPrivate: true })).unchanged).toBe(false);
  });

  it("rejects a publishConfig.directory that is missing or a file", async () => {
    await writeLib({ ...libManifest, publishConfig: { directory: "out" } });
    await expect(publish(lib)).rejects.toThrow('publishConfig.directory "out" does not exist');

    await writeFile(join(lib, "out"), "");
    await expect(publish(lib)).rejects.toThrow('publishConfig.directory "out" is not a directory');
    expect(await exists(getStoreEntryPath("lib", "1.0.0"))).toBe(false);
  });

  it("publishes every file of a publishConfig.directory without its own package.json", async () => {
    await writeLib({ ...libManifest, publishConfig: { directory: "out" } });
    await mkdir(join(lib, "out"), { recursive: true });
    await writeFile(join(lib, "out", "bundle.js"), "bundled");

    await publish(lib);

    expect(await storedFile("bundle.js")).toBe("bundled");
    expect(await storedFile("package.json")).toContain('"name": "lib"');
  });
});

describe("publish workspace: paths", () => {
  it("resolves them to the version of the package they point at, as pnpm does", async () => {
    root = await createWorkspace([
      { name: "lib", dependencies: { shared: "workspace:../shared", renamed: "workspace:../shared/" } },
      { name: "shared" },
    ]);

    await publish(workspacePackageDir(root, "lib"));

    const manifest = await storedFile("package.json");
    expect(manifest).toContain('"shared": "1.0.0"');
    expect(manifest).toContain('"renamed": "npm:shared@1.0.0"');
    expect(consola.warn).not.toHaveBeenCalled();
  });

  it("keeps a path to nothing, with a warning", async () => {
    root = await createWorkspace([{ name: "lib", dependencies: { gone: "workspace:../gone" } }]);

    await publish(workspacePackageDir(root, "lib"));

    expect(await storedFile("package.json")).toContain('"workspace:../gone"');
    expect(consola.warn).toHaveBeenCalledWith(expect.stringContaining('workspace: specifier for "gone" could not be resolved'));
  });

  it("resolves each workspace's own versions when two publish at once", async () => {
    root = await createWorkspace([{ name: "lib", dependencies: { shared: "workspace:*" } }, { name: "shared" }]);
    const other = await createWorkspace([{ name: "other-lib", dependencies: { shared: "workspace:*" } }, { name: "shared" }]);
    try {
      await writeFile(
        join(workspacePackageDir(other, "shared"), "package.json"),
        JSON.stringify({ name: "shared", version: "9.0.0" })
      );

      await Promise.all([publish(workspacePackageDir(root, "lib")), publish(workspacePackageDir(other, "other-lib"))]);

      expect(await storedFile("package.json")).toContain('"shared": "1.0.0"');
      const stored = join(getStoreEntryPath("other-lib", "1.0.0"), "package", "package.json");
      expect(await readFile(stored, "utf-8")).toContain('"shared": "9.0.0"');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("publish malformed dependency fields", () => {
  it.each([
    ["a string", "left-pad"],
    ["ranges that are not strings", { "left-pad": 1, other: null }],
  ])("keeps %s as it is", async (_case, dependencies) => {
    await writeLib({ ...libManifest, dependencies });

    await publish(lib);

    expect(JSON.parse(await storedFile("package.json"))).toMatchObject({ dependencies });
  });
});

describe("publish catalog: specifiers", () => {
  it("resolves default and named catalogs and keeps unknown ones with a warning", async () => {
    root = await createWorkspace([
      {
        name: "lib",
        dependencies: { react: "catalog:", lodash: "catalog:legacy", left: "catalog:nope" },
      },
    ]);
    await writeFile(
      join(root, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\ncatalog:\n  react: ^18.2.0\ncatalogs:\n  legacy:\n    lodash: ^3.0.0\n"
    );

    await publish(workspacePackageDir(root, "lib"));

    const manifest = await storedFile("package.json");
    expect(manifest).toContain('"react": "^18.2.0"');
    expect(manifest).toContain('"lodash": "^3.0.0"');
    expect(manifest).toContain('"left": "catalog:nope"');
    expect(consola.warn).toHaveBeenCalledWith(expect.stringContaining('catalog: specifier for "left" could not be resolved'));
  });

  it("leaves catalog: specifiers alone outside a pnpm workspace", async () => {
    await writeLib({ ...libManifest, dependencies: { react: "catalog:" } });

    await publish(lib);

    expect(await storedFile("package.json")).toContain('"react":"catalog:"');
  });
});

describe("publish file modes", () => {
  it.skipIf(process.platform === "win32")("publishes a file that became executable", async () => {
    await writeLib(libManifest);
    await publish(lib);
    await chmod(join(lib, "dist", "index.js"), 0o755);

    expect((await publish(lib)).unchanged).toBe(false);

    const stored = await stat(join(getStoreEntryPath("lib", "1.0.0"), "package", "dist", "index.js"));
    expect(stored.mode & 0o111).toBe(0o111);
  });
});

describe("publish lifecycle hooks", () => {
  const loggedHooks = {
    preknarr: "node hook.cjs",
    prepack: "node hook.cjs",
    postpack: "node hook.cjs",
    postknarr: "node hook.cjs",
  };

  async function writeHookLogger(): Promise<void> {
    await writeFile(
      join(lib, "hook.cjs"),
      "require('fs').appendFileSync('hooks.log', process.env.npm_lifecycle_event + '\\n');\n"
    );
  }

  async function hookLog(): Promise<string[]> {
    return (await readFile(join(lib, "hooks.log"), "utf-8")).trim().split("\n");
  }

  it("runs postpack and postknarr when the publish fails after prepack", async () => {
    await writeLib({ ...libManifest, private: true, scripts: loggedHooks });
    await writeHookLogger();

    await expect(publish(lib)).rejects.toThrow('Package "lib" is private');

    expect(await hookLog()).toEqual(["preknarr", "prepack", "postpack", "postknarr"]);
  });

  it("runs postpack and postknarr when the content is unchanged", async () => {
    await writeLib({ ...libManifest, scripts: loggedHooks });
    await writeHookLogger();

    await publish(lib);
    const second = await publish(lib);

    expect(second.unchanged).toBe(true);
    expect(await hookLog()).toEqual([
      "preknarr", "prepack", "postpack", "postknarr",
      "preknarr", "prepack", "postpack", "postknarr",
    ]);
  });

  it("publishes again when the store entry has lost its package files", async () => {
    await writeLib(libManifest);
    const first = await publish(lib);
    const packageDir = getStorePackagePath(first.name, first.version);
    const shipped = await readdir(packageDir);
    await rm(packageDir, { recursive: true });

    const second = await publish(lib);

    expect(second.unchanged).not.toBe(true);
    expect(await readdir(packageDir)).toEqual(shipped);
  });

  describe("KNARR_HOOK_TIMEOUT", () => {
    afterEach(() => {
      delete process.env.KNARR_HOOK_TIMEOUT;
    });

    it.each(["abc", "0", "-5", "1.5", "99999999999"])("rejects %j before running a hook", async (value) => {
      process.env.KNARR_HOOK_TIMEOUT = value;
      await writeLib({ ...libManifest, scripts: loggedHooks });
      await writeHookLogger();

      await expect(publish(lib)).rejects.toThrow(
        `KNARR_HOOK_TIMEOUT must be a whole number of milliseconds from 1 to 2147483647, got "${value}"`
      );
      expect(await exists(join(lib, "hooks.log"))).toBe(false);
    });

    it("uses a valid value as the hook timeout", async () => {
      process.env.KNARR_HOOK_TIMEOUT = "300";
      await writeLib({ ...libManifest, scripts: { preknarr: "node -e \"setTimeout(() => {}, 1000)\"" } });

      await expect(publish(lib)).rejects.toThrow("preknarr script timed out after 0.3s");
      await new Promise((r) => setTimeout(r, 1500));
    }, 15_000);

    it("leaves no hook process running after a timeout", async () => {
      process.env.KNARR_HOOK_TIMEOUT = "1500";
      await writeFile(
        join(lib, "slow-hook.cjs"),
        [
          "const { writeFileSync } = require('node:fs');",
          "writeFileSync('hook-started', 'yes');",
          "setTimeout(() => writeFileSync('hook-outlived-timeout', 'yes'), 3000);",
        ].join("\n")
      );
      await writeLib({ ...libManifest, scripts: { preknarr: "node slow-hook.cjs" } });

      await expect(publish(lib)).rejects.toThrow("preknarr script timed out");
      await new Promise((r) => setTimeout(r, 4000));

      expect(await exists(join(lib, "hook-started"))).toBe(true);
      expect(await exists(join(lib, "hook-outlived-timeout"))).toBe(false);
    }, 30_000);
  });

  it("runs the hooks of concurrent publishes of one directory one publish at a time", async () => {
    const scripts = { prepack: "node strip.cjs", postpack: "node restore.cjs" };
    await writeLib({ ...libManifest, scripts });
    await writeFile(
      join(lib, "strip.cjs"),
      [
        "const fs = require('fs');",
        "fs.copyFileSync('package.json', 'package.json.backup');",
        "const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));",
        "delete pkg.scripts;",
        "fs.writeFileSync('package.json', JSON.stringify(pkg));",
      ].join("\n")
    );
    await writeFile(join(lib, "restore.cjs"), "require('fs').renameSync('package.json.backup', 'package.json');\n");
    await publish(lib);

    const results = await Promise.allSettled([publish(lib), publish(lib)]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const manifest = JSON.parse(await readFile(join(lib, "package.json"), "utf-8")) as { scripts?: unknown };
    expect(manifest.scripts).toEqual(scripts);
    expect(await exists(join(lib, "package.json.backup"))).toBe(false);
  });
});

describe("publish under --dry-run", () => {
  it("records skipped lifecycle hooks and writes nothing to the store", async () => {
    await writeLib({ ...libManifest, scripts: { preknarr: "node -e \"process.exit(1)\"", prepack: "echo prepack" } });
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    resetMutations();

    await publish(lib);

    const skipped = getMutations().filter((m) => m.type === "lifecycle-skip").map((m) => m.detail);
    expect(skipped).toEqual(['preknarr: node -e "process.exit(1)"', "prepack: echo prepack"]);
    expect(await exists(getStoreEntryPath("lib", "1.0.0"))).toBe(false);
  });

  it.each(["preknarr", "prepack"])("does not expect the output of a %s build it skips", async (hook) => {
    await writeLib({ ...libManifest, main: "dist/built-by-hook.js", scripts: { [hook]: "node build.js" } });
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();

    await expect(publish(lib, { preflight: "enforce" })).resolves.toMatchObject({ name: "lib" });
    if (hook === "prepack") {
      await expect(publish(lib, { preflight: "enforce", runScripts: false })).rejects.toThrow("MISSING_PATH");
    }
  });
});
