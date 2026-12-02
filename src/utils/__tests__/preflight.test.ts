import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PREFLIGHT_CODES,
  PreflightError,
  enforcePreflight,
  preflightMode,
  runPreflightChecks,
} from "../preflight.js";

let dir: string;

async function writePackage(manifest: object | string, files: string[] = []): Promise<void> {
  await writeFile(join(dir, "package.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const file of files) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "");
  }
}

async function codes(): Promise<string[]> {
  return (await runPreflightChecks(dir)).map((issue) => issue.code);
}

async function messages(): Promise<string[]> {
  return (await runPreflightChecks(dir)).map((issue) => issue.message);
}

async function severities(): Promise<string[]> {
  return (await runPreflightChecks(dir)).map((issue) => issue.severity);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "KNARR-preflight-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("runPreflightChecks", () => {
  it("reports a missing package.json as an error", async () => {
    expect(await runPreflightChecks(dir)).toEqual([
      { code: "NO_PACKAGE_JSON", severity: "error", message: "No package.json found" },
    ]);
  });

  it("reports invalid JSON as an error", async () => {
    await writePackage("{ nope");
    expect(await runPreflightChecks(dir)).toEqual([
      { code: "INVALID_PACKAGE_JSON", severity: "error", message: "package.json is not valid JSON" },
    ]);
  });

  it("finds nothing wrong with a complete package", async () => {
    await writePackage(
      {
        name: "ok",
        files: ["dist"],
        main: "dist/index.cjs",
        module: "dist/index.mjs",
        types: "dist/index.d.ts",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.mjs", require: "./dist/index.cjs" },
          "./package.json": "./package.json",
          "./feature": "pkg-name-not-a-path",
        },
        bin: { ok: "dist/cli.js" },
      },
      ["dist/index.cjs", "dist/index.mjs", "dist/index.d.ts", "dist/cli.js"],
    );
    expect(await runPreflightChecks(dir)).toEqual([]);
  });

  it("warns when files is missing or empty", async () => {
    await writePackage({ name: "x" });
    expect(await runPreflightChecks(dir)).toEqual([
      expect.objectContaining({ code: "EMPTY_FILES", severity: "warn" }),
    ]);
    await writePackage({ name: "x", files: [] });
    expect(await codes()).toEqual(["EMPTY_FILES"]);
  });

  it("errors for each top-level entry field that points nowhere", async () => {
    await writePackage({ name: "x", files: ["dist"], main: "dist/a.js", module: "dist/b.mjs", typings: "dist/c.d.ts", exports: "./dist/d.js", bin: "dist/e.js" });
    expect(await messages()).toEqual([
      '"main" points to "dist/a.js" which is not in the published files',
      '"module" points to "dist/b.mjs" which is not in the published files',
      '"typings" points to "dist/c.d.ts" which is not in the published files',
      '"exports" points to "./dist/d.js" which is not in the published files',
      '"bin" points to "dist/e.js" which is not in the published files',
    ]);
    expect(await codes()).toEqual([
      "MISSING_PATH",
      "MISSING_PATH",
      "MISSING_PATH",
      "MISSING_PATH",
      "BIN_PATH_MISSING",
    ]);
    expect(await severities()).toEqual(["error", "error", "error", "error", "error"]);
  });

  it("reports a missing named bin target as BIN_PATH_MISSING", async () => {
    await writePackage({ name: "x", files: ["dist"], bin: { "x-cli": "dist/cli.js" } });
    expect(await runPreflightChecks(dir)).toEqual([
      {
        code: "BIN_PATH_MISSING",
        severity: "error",
        message: '"bin.x-cli" points to "dist/cli.js" which is not in the published files',
      },
    ]);
  });

  it("checks the paths publishConfig actually publishes", async () => {
    await writePackage(
      {
        name: "x",
        files: ["dist"],
        main: "src/index.ts",
        publishConfig: { main: "dist/index.js" },
      },
      ["dist/index.js"],
    );
    expect(await codes()).toEqual([]);
  });

  it("checks a publishConfig.directory tree against its own manifest", async () => {
    await mkdir(join(dir, "out"), { recursive: true });
    await writeFile(
      join(dir, "out", "package.json"),
      JSON.stringify({ name: "x", version: "1.0.0", files: ["index.js"], main: "index.js" }),
    );
    await writePackage({ name: "x", files: ["out"], main: "nope.js", publishConfig: { directory: "out" } });
    expect(await codes()).toEqual(["MISSING_PATH"]);

    await writeFile(join(dir, "out", "index.js"), "");
    expect(await codes()).toEqual([]);
  });

  it("reports entry points as missing when publishConfig.directory does not exist yet", async () => {
    await writePackage({ name: "x", files: ["out"], main: "index.js", publishConfig: { directory: "out" } });
    expect(await codes()).toEqual(["MISSING_PATH"]);
  });

  it("resolves types through its index and ignores typings when types is a string", async () => {
    await writePackage({ name: "x", files: ["dist"], types: "dist", typings: "missing.d.ts" }, ["dist/index.d.ts"]);
    expect(await codes()).toEqual([]);
  });

  it("errors when no candidate for types exists", async () => {
    await writePackage({ name: "x", files: ["dist"], types: "dist", typings: "missing.d.ts" }, ["dist/index.js"]);
    expect(await messages()).toEqual(['"types" points to "dist" which is not in the published files']);
  });

  it("accepts extensionless main, module and typings the way Node and TypeScript resolve them", async () => {
    await writePackage(
      { name: "x", files: ["lib", "types"], main: "lib/index", module: "lib", typings: "types/index" },
      ["lib/index.js", "types/index.d.ts"],
    );
    expect(await codes()).toEqual([]);
  });

  it("accepts a wildcard export whose static directory exists", async () => {
    await writePackage({ name: "x", files: ["dist"], exports: { ".": "./dist/a.js", "./*": "./dist/*.js" } }, [
      "dist/a.js",
    ]);
    expect(await codes()).toEqual([]);
  });

  it("accepts a wildcard inside nested conditions", async () => {
    await writePackage(
      {
        name: "x",
        files: ["dist"],
        exports: { "./*": { types: "./dist/*.d.ts", node: { import: "./dist/*.mjs" }, default: "./dist/*.js" } },
      },
      ["dist/a.js"],
    );
    expect(await codes()).toEqual([]);
  });

  it("errors when a wildcard export's static directory is missing", async () => {
    await writePackage({ name: "x", files: ["dist"], exports: { "./*": "./nope/*.js" } }, ["dist/a.js"]);
    expect(await messages()).toEqual([
      'exports["./*"] points to "./nope/*.js" which is not in the published files',
    ]);
  });

  it("accepts a legacy folder export target", async () => {
    await writePackage({ name: "x", files: ["lib"], exports: { "./lib/": "./lib/" } }, ["lib/a.js"]);
    expect(await codes()).toEqual([]);
  });

  it("errors when a legacy folder export target is missing", async () => {
    await writePackage({ name: "x", files: ["lib"], exports: { "./lib/": "./gone/" } }, ["lib/a.js"]);
    expect(await codes()).toEqual(["EXPORTS_PATH_MISSING"]);
  });

  it("checks the first valid entry of a fallback array, as Node resolves it", async () => {
    await writePackage(
      {
        name: "x",
        files: ["dist"],
        exports: {
          ".": ["not-a-relative-target", "./dist/a.js", "./dist/missing.js"],
          "./b": { import: ["./dist/a.js", "./dist/missing.mjs"] },
        },
      },
      ["dist/a.js"],
    );
    expect(await codes()).toEqual([]);
  });

  it("errors when the first valid entry of a fallback array is missing, even if a later one exists", async () => {
    await writePackage(
      {
        name: "x",
        files: ["dist"],
        exports: {
          ".": ["./dist/missing.js", "./dist/a.js"],
          "./c": [{ types: "./dist/a.js", import: "./dist/missing.mjs" }, "./dist/a.js"],
        },
      },
      ["dist/a.js"],
    );
    expect(await messages()).toEqual([
      'exports["."] points to "./dist/missing.js" which is not in the published files',
      'exports["./c"].import points to "./dist/missing.mjs" which is not in the published files',
    ]);
  });

  it("errors for missing paths anywhere in the exports map, including nested conditions", async () => {
    await writePackage({
      name: "x",
      files: ["dist"],
      exports: {
        "./a": "./dist/a.js",
        "./b": { import: "./dist/b.mjs", node: { require: "./dist/b.cjs" } },
        "./c": null,
      },
    });
    expect(await messages()).toEqual([
      'exports["./a"] points to "./dist/a.js" which is not in the published files',
      'exports["./b"].import points to "./dist/b.mjs" which is not in the published files',
      'exports["./b"].require points to "./dist/b.cjs" which is not in the published files',
    ]);
  });

  it("warns when the types condition comes after a code condition", async () => {
    const files = ["dist/i.mjs", "dist/i.d.ts", "dist/i.cjs"];
    await writePackage({ name: "x", files: ["dist"], exports: { ".": { import: "./dist/i.mjs", types: "./dist/i.d.ts" } } }, files);
    expect(await codes()).toEqual(["TYPES_CONDITION_ORDER"]);

    await writePackage({ name: "x", files: ["dist"], exports: { ".": { default: "./dist/i.cjs", types: "./dist/i.d.ts" } } });
    expect(await codes()).toEqual(["TYPES_CONDITION_ORDER"]);

    await writePackage({ name: "x", files: ["dist"], exports: { ".": { types: "./dist/i.d.ts", require: "./dist/i.cjs" } } });
    expect(await codes()).toEqual([]);

    await writePackage({ name: "x", files: ["dist"], exports: { ".": { node: "./dist/i.cjs", types: "./dist/i.d.ts" } } });
    expect(await codes()).toEqual([]);
  });

  it("errors when main exists on disk but files leaves it out of the published files", async () => {
    await writePackage(
      { name: "x", type: "module", main: "./src/index.js", types: "src/index.d.ts", files: ["dist"] },
      ["src/index.js", "src/index.d.ts", "dist/index.js"],
    );
    expect(await runPreflightChecks(dir)).toEqual([
      { code: "MISSING_PATH", severity: "error", message: '"main" points to "./src/index.js" which is not in the published files' },
      { code: "MISSING_PATH", severity: "error", message: '"types" points to "src/index.d.ts" which is not in the published files' },
    ]);
  });

  it("errors when an exports target or its wildcard directory is left out of the published files", async () => {
    await writePackage(
      { name: "x", files: ["dist"], exports: { ".": "./src/index.js", "./*": "./src/*.js", "./dist": "./dist/a.js" } },
      ["src/index.js", "src/b.js", "dist/a.js"],
    );
    expect(await codes()).toEqual(["EXPORTS_PATH_MISSING", "EXPORTS_PATH_MISSING"]);
  });

  it("matches declared paths with a leading ./ or Windows separators against the published files", async () => {
    await writePackage(
      { name: "x", files: ["dist"], main: String.raw`.\dist\index.js`, types: "./dist/", exports: { ".": "./dist/index.js", "./*": "./dist/*" } },
      ["dist/index.js", "dist/index.d.ts"],
    );
    expect(await codes()).toEqual([]);
  });

  it("checks a string react-native field the way Metro resolves it and ignores the object form", async () => {
    await writePackage({ name: "x", files: ["dist"], main: "dist/index.js", "react-native": "./dist/nope.js" }, ["dist/index.js"]);
    expect(await messages()).toEqual(['"react-native" points to "./dist/nope.js" which is not in the published files']);

    await writePackage({ name: "x", files: ["dist"], main: "dist/index.js", "react-native": "./src/index.ts" }, ["src/index.ts"]);
    expect(await messages()).toEqual(['"react-native" points to "./src/index.ts" which is not in the published files']);

    await writePackage({ name: "x", files: ["src"], main: "src/index.js", "react-native": "src/index" }, ["src/index.js", "src/index.native.tsx"]);
    expect(await codes()).toEqual([]);

    await writePackage({ name: "x", files: ["dist"], main: "dist/index.js", "react-native": { "./dist/index.js": "./dist/gone.js" } });
    expect(await codes()).toEqual([]);
  });

  it("checks each named bin and skips non-string values", async () => {
    await writePackage({ name: "x", files: ["bin"], bin: { good: "bin/good.js", bad: "bin/bad.js", odd: 42 } }, ["bin/good.js"]);
    expect(await messages()).toEqual(['"bin.bad" points to "bin/bad.js" which is not in the published files']);
  });
});

describe("enforcePreflight", () => {
  it("throws on an error and names the escape hatch", async () => {
    await writePackage({ name: "x", files: ["dist"], main: "dist/index.js" });
    const error = await enforcePreflight(dir, "enforce").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).message).toContain("[MISSING_PATH]");
    expect((error as PreflightError).message).toContain("--no-check");
    expect((error as PreflightError).issues.map((issue) => issue.code)).toEqual(["MISSING_PATH"]);
  });

  it("returns the issues instead of throwing in report mode", async () => {
    await writePackage({ name: "x", files: ["dist"], main: "dist/index.js" });
    expect((await enforcePreflight(dir, "report")).map((issue) => issue.code)).toEqual([
      "MISSING_PATH",
    ]);
  });

  it("does not throw for warnings alone", async () => {
    await writePackage({ name: "x" });
    expect((await enforcePreflight(dir, "enforce")).map((issue) => issue.code)).toEqual([
      "EMPTY_FILES",
    ]);
  });
});

describe("preflightMode", () => {
  it("maps the check flag and watch mode to a publish outcome", () => {
    expect(preflightMode(true, false)).toBe("enforce");
    expect(preflightMode(true, true)).toBe("report");
    expect(preflightMode(false, false)).toBeUndefined();
    expect(preflightMode(false, true)).toBeUndefined();
  });
});

describe("PREFLIGHT_CODES", () => {
  it("matches the codes documented for knarr check", async () => {
    const docs = await readFile(new URL("../../../docs/commands.md", import.meta.url), "utf-8");
    const section = docs.slice(
      docs.indexOf("## `knarr check`"),
      docs.indexOf("## Global flags")
    );
    const documented = [...section.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((match) => match[1] ?? "");
    expect(documented.length).toBeGreaterThan(0);
    const byName = (a: string, b: string): number => a.localeCompare(b);
    expect([...documented].sort(byName)).toEqual([...PREFLIGHT_CODES].sort(byName));
  });
});
