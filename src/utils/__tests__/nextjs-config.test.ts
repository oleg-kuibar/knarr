import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  addToTranspilePackages,
  hasTranspilePackage,
  removeFromTranspilePackages,
} from "../nextjs-config.js";

describe("next.config rewriting edge cases", () => {
  let tempDir: string;
  const configPath = () => join(tempDir, "next.config.js");

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-next-edge-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reports whether a package is in transpilePackages", async () => {
    await writeFile(configPath(), "module.exports = {\n  transpilePackages: [\n    'a',\n    \"my-lib\",\n  ],\n};\n");
    expect(await hasTranspilePackage(configPath(), "my-lib")).toEqual({ configured: true });
    expect(await hasTranspilePackage(configPath(), "other")).toEqual({ configured: false });
    await writeFile(configPath(), "module.exports = {};\n");
    expect(await hasTranspilePackage(configPath(), "my-lib")).toEqual({ configured: false });
    expect(await hasTranspilePackage(join(tempDir, "missing.js"), "my-lib")).toEqual({
      configured: false,
      error: "could not read config file",
    });
  });

  it("adds to a named config object", async () => {
    await writeFile(configPath(), "const nextConfig = {\n  reactStrictMode: true,\n};\nexport default nextConfig;\n");
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });
    expect(await readFile(configPath(), "utf-8")).toBe(
      "const nextConfig = {\n  transpilePackages: ['my-lib'],\n  reactStrictMode: true,\n};\nexport default nextConfig;\n",
    );
  });

  it("switches to one entry per line past three packages", async () => {
    await writeFile(configPath(), "module.exports = {\n    transpilePackages: ['a', 'b', 'c'],\n};\n");
    await addToTranspilePackages(configPath(), "d");
    expect(await readFile(configPath(), "utf-8")).toBe(
      "module.exports = {\n    transpilePackages: [\n        'a',\n        'b',\n        'c',\n        'd',\n    ],\n};\n",
    );
  });

  it("refuses wrapped, chained, dynamic and unrecognized configs without writing", async () => {
    const cases: [string, string][] = [
      ["const withMDX = require('@next/mdx')();\nmodule.exports = withMDX({ reactStrictMode: true });\n", "config too complex (wrapper function pattern)"],
      ["module.exports = withA(withB(config));\n", "config too complex (chained wrapper functions)"],
      ["export default function config() { return {}; }\n", "config too complex (dynamic export (function))"],
      ["module.exports = require('./base');\n", "unrecognized config pattern"],
    ];
    for (const [content, error] of cases) {
      await writeFile(configPath(), content);
      expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({ modified: false, error });
      expect(await readFile(configPath(), "utf-8")).toBe(content);
    }
  });

  it("keeps spreads and identifiers in transpilePackages", async () => {
    await writeFile(
      configPath(),
      "const shared = { transpile: ['base'] };\nconst UI = '@acme/ui';\nmodule.exports = {\n  transpilePackages: [...shared.transpile, UI, 'local-ui'],\n};\n",
    );
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });
    const out = await readFile(configPath(), "utf-8");
    expect(out).toContain("...shared.transpile");
    expect(out).toContain("UI,");
    expect(out).toContain("'local-ui'");
    expect(out).toContain("'my-lib'");
  });

  it("ignores a commented-out transpilePackages and edits the real config", async () => {
    const content = "module.exports = {\n  // transpilePackages: ['old'],\n  reactStrictMode: true,\n};\n";
    await writeFile(configPath(), content);
    expect(await hasTranspilePackage(configPath(), "old")).toEqual({ configured: false });
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });
    const out = await readFile(configPath(), "utf-8");
    expect(out).toContain("  // transpilePackages: ['old'],");
    expect(out).toContain("transpilePackages: ['my-lib'],");
  });

  it("adds to the stock typed next.config.ts object", async () => {
    const tsPath = join(tempDir, "next.config.ts");
    await writeFile(
      tsPath,
      'import type { NextConfig } from "next";\n\nconst nextConfig: NextConfig = {\n  reactStrictMode: true,\n};\n\nexport default nextConfig;\n',
    );
    expect(await addToTranspilePackages(tsPath, "my-lib")).toEqual({ modified: true });
    expect(await readFile(tsPath, "utf-8")).toBe(
      'import type { NextConfig } from "next";\n\nconst nextConfig: NextConfig = {\n  transpilePackages: [\'my-lib\'],\n  reactStrictMode: true,\n};\n\nexport default nextConfig;\n',
    );
  });

  it("refuses a transpilePackages that is not an array literal", async () => {
    const content = "const pkgs = ['a'];\nmodule.exports = {\n  transpilePackages: pkgs,\n};\n";
    await writeFile(configPath(), content);
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({
      modified: false,
      error: "config too complex (transpilePackages is not an array literal)",
    });
    expect(await readFile(configPath(), "utf-8")).toBe(content);
  });

  it("removes only the named package, keeping spreads and identifiers", async () => {
    await writeFile(
      configPath(),
      "module.exports = {\n  transpilePackages: [...shared, UI, 'my-lib'],\n};\n",
    );
    expect(await removeFromTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });
    expect(await readFile(configPath(), "utf-8")).toBe(
      "module.exports = {\n  transpilePackages: [...shared, UI],\n};\n",
    );
  });

  it("leaves a commented-out transpilePackages alone on remove", async () => {
    const content = "module.exports = {\n  // transpilePackages: ['my-lib'],\n};\n";
    await writeFile(configPath(), content);
    expect(await removeFromTranspilePackages(configPath(), "my-lib")).toEqual({ modified: false });
    expect(await readFile(configPath(), "utf-8")).toBe(content);
  });

  it("keeps a comment in transpilePackages without leaving a hole in the array", async () => {
    const before = "module.exports = {\n  transpilePackages: [\n    'shared-ui',\n    // keep this list sorted\n  ],\n};\n";
    await writeFile(configPath(), before);

    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });

    expect(await readFile(configPath(), "utf-8")).toBe(
      "module.exports = {\n  transpilePackages: [\n    'shared-ui',\n    // keep this list sorted\n    'my-lib',\n  ],\n};\n",
    );
    expect(await removeFromTranspilePackages(configPath(), "my-lib")).toEqual({ modified: true });
    expect(await readFile(configPath(), "utf-8")).toBe(before);
  });

  it("refuses a quoted transpilePackages key instead of adding a second one", async () => {
    const content = 'module.exports = {\n  "transpilePackages": ["a"],\n};\n';
    await writeFile(configPath(), content);
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({
      modified: false,
      error: "config too complex (transpilePackages is a quoted key)",
    });
    expect(await readFile(configPath(), "utf-8")).toBe(content);
  });

  it.each([
    [
      "a shorthand transpilePackages key",
      "const transpilePackages = ['a'];\nmodule.exports = { transpilePackages, reactStrictMode: true };\n",
      "transpilePackages is a shorthand property",
    ],
    [
      "a spread of a shared config",
      "module.exports = { ...shared, reactStrictMode: true };\n",
      "the config object has a spread",
    ],
  ])("refuses %s instead of adding a key it would override", async (_case, content, reason) => {
    await writeFile(configPath(), content);
    expect(await addToTranspilePackages(configPath(), "my-lib")).toEqual({
      modified: false,
      error: `config too complex (${reason})`,
    });
    expect(await readFile(configPath(), "utf-8")).toBe(content);
  });

  it("leaves configs without the package untouched on remove", async () => {
    const content = "module.exports = { transpilePackages: ['a'] };\n";
    await writeFile(configPath(), content);
    expect(await removeFromTranspilePackages(configPath(), "my-lib")).toEqual({ modified: false });
    await writeFile(configPath(), "module.exports = {};\n");
    expect(await removeFromTranspilePackages(configPath(), "my-lib")).toEqual({ modified: false });
    expect(await readFile(configPath(), "utf-8")).toBe("module.exports = {};\n");
  });
});

describe("addToTranspilePackages", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("adds to existing transpilePackages array", async () => {
    const configPath = join(tempDir, "next.config.js");
    await writeFile(
      configPath,
      `module.exports = {\n  transpilePackages: ['existing-pkg'],\n};\n`
    );

    const result = await addToTranspilePackages(configPath, "new-pkg");

    expect(result.modified).toBe(true);
    const content = await readFile(configPath, "utf-8");
    expect(content).toContain("existing-pkg");
    expect(content).toContain("new-pkg");
  });

  it("skips if package is already present", async () => {
    const configPath = join(tempDir, "next.config.js");
    await writeFile(
      configPath,
      `module.exports = {\n  transpilePackages: ['my-pkg'],\n};\n`
    );

    const result = await addToTranspilePackages(configPath, "my-pkg");

    expect(result.modified).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("adds when no transpilePackages exists (module.exports = {})", async () => {
    const configPath = join(tempDir, "next.config.js");
    await writeFile(configPath, `module.exports = {\n  reactStrictMode: true,\n};\n`);

    const result = await addToTranspilePackages(configPath, "my-pkg");

    expect(result.modified).toBe(true);
    const content = await readFile(configPath, "utf-8");
    expect(content).toContain("transpilePackages");
    expect(content).toContain("my-pkg");
  });

  it("adds when no transpilePackages exists (export default {})", async () => {
    const configPath = join(tempDir, "next.config.mjs");
    await writeFile(configPath, `export default {\n  reactStrictMode: true,\n};\n`);

    const result = await addToTranspilePackages(configPath, "my-pkg");

    expect(result.modified).toBe(true);
    const content = await readFile(configPath, "utf-8");
    expect(content).toContain("transpilePackages");
    expect(content).toContain("my-pkg");
  });

  it("returns error for missing config file", async () => {
    const configPath = join(tempDir, "nonexistent.config.js");

    const result = await addToTranspilePackages(configPath, "my-pkg");

    expect(result.modified).toBe(false);
    expect(result.error).toBe("could not read config file");
  });
});

describe("removeFromTranspilePackages", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("removes a package from the array", async () => {
    const configPath = join(tempDir, "next.config.js");
    await writeFile(
      configPath,
      `module.exports = {\n  transpilePackages: ['keep-pkg', 'remove-pkg'],\n};\n`
    );

    const result = await removeFromTranspilePackages(configPath, "remove-pkg");

    expect(result.modified).toBe(true);
    const content = await readFile(configPath, "utf-8");
    expect(content).toContain("keep-pkg");
    expect(content).not.toContain("remove-pkg");
  });

  it("removes the last item from the array", async () => {
    const configPath = join(tempDir, "next.config.js");
    await writeFile(
      configPath,
      `module.exports = {\n  transpilePackages: ['only-pkg'],\n};\n`
    );

    const result = await removeFromTranspilePackages(configPath, "only-pkg");

    expect(result.modified).toBe(true);
    const content = await readFile(configPath, "utf-8");
    expect(content).toContain("transpilePackages: []");
    expect(content).not.toContain("only-pkg");
  });

  it("returns not modified for missing config file", async () => {
    const configPath = join(tempDir, "nonexistent.config.js");

    const result = await removeFromTranspilePackages(configPath, "my-pkg");

    expect(result.modified).toBe(false);
  });
});
