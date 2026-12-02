import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, platform } from "node:os";
import {
  resolveBinEntries,
  createBinLinks,
  removeBinLinks,
  parseShebangInterpreter,
} from "../bin-linker.js";
import { exists } from "../fs.js";
import { asPackageJson, parseJsonObject } from "../json.js";
import { initFlags } from "../logger.js";
import { getMutations, resetMutations } from "../dry-run.js";
import type { PackageJson } from "../../types.js";

describe("resolveBinEntries", () => {
  it("never names a bin 'undefined' for a malformed scoped name", () => {
    const pkg: PackageJson = { name: "@scope", version: "1.0.0", bin: "./cli.js" };
    expect(Object.keys(resolveBinEntries(pkg))).toEqual(["@scope"]);
  });

  it("skips bin entries that are not paths", () => {
    const pkg = asPackageJson(parseJsonObject('{"name":"lib","version":"1.0.0","bin":{"good":"./cli.js","bad":5}}'));
    expect(pkg && resolveBinEntries(pkg)).toEqual({ good: "./cli.js" });
  });

  it("returns empty object when no bin field", () => {
    const pkg: PackageJson = { name: "test", version: "1.0.0" };
    expect(resolveBinEntries(pkg)).toEqual({});
  });

  it("resolves string bin field to package name", () => {
    const pkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: "./dist/cli.js",
    };
    expect(resolveBinEntries(pkg)).toEqual({ "my-cli": "./dist/cli.js" });
  });

  it("strips scope from string bin name", () => {
    const pkg: PackageJson = {
      name: "@scope/my-tool",
      version: "1.0.0",
      bin: "./dist/cli.js",
    };
    expect(resolveBinEntries(pkg)).toEqual({ "my-tool": "./dist/cli.js" });
  });

  it("passes through object bin field as-is", () => {
    const pkg: PackageJson = {
      name: "multi-bin",
      version: "1.0.0",
      bin: {
        "cmd-a": "./dist/a.js",
        "cmd-b": "./dist/b.js",
      },
    };
    const result = resolveBinEntries(pkg);
    expect(result).toEqual({
      "cmd-a": "./dist/a.js",
      "cmd-b": "./dist/b.js",
    });
  });
});

describe("parseShebangInterpreter", () => {
  it("defaults to node when no shebang exists", () => {
    expect(parseShebangInterpreter("console.log('hi');\n")).toBe("node");
  });

  it("detects node shebangs", () => {
    expect(parseShebangInterpreter("#!/usr/bin/env node\nconsole.log('hi');\n")).toBe("node");
  });

  it("detects bun shebangs", () => {
    expect(parseShebangInterpreter("#!/usr/bin/env bun\nconsole.log('hi');\n")).toBe("bun");
  });

  it("detects env -S shebang interpreters", () => {
    expect(parseShebangInterpreter("#!/usr/bin/env -S bun run\nconsole.log('hi');\n")).toBe("bun");
  });

  it("detects direct shebang interpreters", () => {
    expect(parseShebangInterpreter("#!/bin/sh\necho hi\n")).toBe("sh");
  });

  it("falls back to node for unsafe interpreter tokens", () => {
    expect(parseShebangInterpreter("#!/usr/bin/env bun;echo bad\n")).toBe("node");
  });
});

describe("createBinLinks and removeBinLinks", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-bin-"));
    // Set up node_modules/my-cli/dist structure
    await mkdir(join(tempDir, "node_modules", "my-cli", "dist"), {
      recursive: true,
    });
    await writeFile(
      join(tempDir, "node_modules", "my-cli", "dist", "cli.js"),
      '#!/usr/bin/env node\nconsole.log("hello");'
    );
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates bin entries in node_modules/.bin/", async () => {
    const pkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "my-cli": "dist/cli.js" },
    };

    const count = await createBinLinks(tempDir, "my-cli", pkg);
    expect(count).toBe(1);

    const binDir = join(tempDir, "node_modules", ".bin");
    expect(await exists(binDir)).toBe(true);

    if (platform() === "win32") {
      // Windows: should have .cmd file
      expect(await exists(join(binDir, "my-cli.cmd"))).toBe(true);
      const cmd = await readFile(join(binDir, "my-cli.cmd"), "utf-8");
      expect(cmd).toContain("ECHO off");
      expect(cmd).toContain('node "%dp0%\\..\\my-cli\\dist\\cli.js" %*');
      // Also should have shell script for Git Bash
      expect(await exists(join(binDir, "my-cli"))).toBe(true);
    } else {
      // Unix: should have symlink
      expect(await exists(join(binDir, "my-cli"))).toBe(true);
    }
  });

  it("returns 0 when no bin field", async () => {
    const pkg: PackageJson = { name: "no-bin", version: "1.0.0" };
    const count = await createBinLinks(tempDir, "no-bin", pkg);
    expect(count).toBe(0);
  });

  it("creates multiple bin links", async () => {
    await mkdir(join(tempDir, "node_modules", "multi", "dist"), {
      recursive: true,
    });
    await writeFile(join(tempDir, "node_modules", "multi", "dist", "a.js"), "");
    await writeFile(join(tempDir, "node_modules", "multi", "dist", "b.js"), "");

    const pkg: PackageJson = {
      name: "multi",
      version: "1.0.0",
      bin: { "cmd-a": "dist/a.js", "cmd-b": "dist/b.js" },
    };

    const count = await createBinLinks(tempDir, "multi", pkg);
    expect(count).toBe(2);
  });

  it("links a bin whose file is not built yet", async () => {
    const pkg: PackageJson = { name: "my-cli", version: "1.0.0", bin: { "my-cli": "dist/missing.js" } };

    expect(await createBinLinks(tempDir, "my-cli", pkg)).toBe(1);
  });

  it.skipIf(platform() === "win32")("never changes the mode of a file the bin links to outside the package", async () => {
    const outside = join(tempDir, "outside.js");
    await writeFile(outside, "", { mode: 0o600 });
    await symlink(outside, join(tempDir, "node_modules", "my-cli", "linked.js"));
    const pkg: PackageJson = { name: "my-cli", version: "1.0.0", bin: { "my-cli": "linked.js" } };

    await createBinLinks(tempDir, "my-cli", pkg);

    expect((await stat(outside)).mode & 0o777).toBe(0o600);
  });

  it("skips bin entries that escape the package directory", async () => {
    const pkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "evil": "../../etc/passwd" },
    };

    const count = await createBinLinks(tempDir, "my-cli", pkg);
    expect(count).toBe(0);
  });

  it("skips unsafe bin command names that escape .bin", async () => {
    const pkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "../../outside": "dist/cli.js" },
    };

    const count = await createBinLinks(tempDir, "my-cli", pkg);

    expect(count).toBe(0);
    expect(await exists(join(tempDir, "outside"))).toBe(false);
  });

  it("removeBinLinks cleans up created links", async () => {
    const pkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "my-cli": "dist/cli.js" },
    };

    await createBinLinks(tempDir, "my-cli", pkg);
    await removeBinLinks(tempDir, pkg);

    const binDir = join(tempDir, "node_modules", ".bin");
    expect(await exists(join(binDir, "my-cli"))).toBe(false);
    if (platform() === "win32") {
      expect(await exists(join(binDir, "my-cli.cmd"))).toBe(false);
    }
  });

  it("never claims or removes a bin entry another package owns", async () => {
    await mkdir(join(tempDir, "node_modules", "other-cli", "dist"), {
      recursive: true,
    });
    await writeFile(
      join(tempDir, "node_modules", "other-cli", "dist", "cli.js"),
      '#!/usr/bin/env node\nconsole.log("other");'
    );
    const otherPkg: PackageJson = {
      name: "other-cli",
      version: "1.0.0",
      bin: { "shared-bin": "dist/cli.js" },
    };
    expect(await createBinLinks(tempDir, "other-cli", otherPkg)).toBe(1);

    const myPkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "shared-bin": "dist/cli.js" },
    };
    expect(await createBinLinks(tempDir, "my-cli", myPkg)).toBe(0);

    await removeBinLinks(tempDir, myPkg);

    const binDir = join(tempDir, "node_modules", ".bin");
    expect(await exists(join(binDir, "shared-bin"))).toBe(true);
    if (platform() === "win32") {
      expect(await exists(join(binDir, "shared-bin.cmd"))).toBe(true);
      expect(await exists(join(binDir, "shared-bin.ps1"))).toBe(true);
    }

    await removeBinLinks(tempDir, otherPkg);
    expect(await exists(join(binDir, "shared-bin"))).toBe(false);
  });

  it("dry-run remove reports only the bin entries it would really delete", async () => {
    await mkdir(join(tempDir, "node_modules", "other-cli", "dist"), {
      recursive: true,
    });
    await writeFile(
      join(tempDir, "node_modules", "other-cli", "dist", "cli.js"),
      '#!/usr/bin/env node\nconsole.log("other");'
    );
    await createBinLinks(tempDir, "other-cli", {
      name: "other-cli",
      version: "1.0.0",
      bin: { "shared-bin": "dist/cli.js" },
    });
    const myPkg: PackageJson = {
      name: "my-cli",
      version: "1.0.0",
      bin: { "shared-bin": "dist/cli.js", "own-bin": "dist/cli.js" },
    };
    await createBinLinks(tempDir, "my-cli", myPkg);

    const originalArgv = process.argv;
    process.argv = ["node", "knarr", "--dry-run"];
    initFlags();
    resetMutations();
    try {
      await removeBinLinks(tempDir, myPkg);
      const unlinked = getMutations()
        .filter((m) => m.type === "bin-unlink")
        .map((m) => m.path);
      expect(unlinked.some((p) => p.includes("own-bin"))).toBe(true);
      expect(unlinked.some((p) => p.includes("shared-bin"))).toBe(false);
    } finally {
      process.argv = originalArgv;
      initFlags();
      resetMutations();
    }
  });
});
