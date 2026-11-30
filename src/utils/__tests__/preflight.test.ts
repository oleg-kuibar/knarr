import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPreflightChecks } from "../preflight.js";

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

  it("warns for each top-level entry field that points nowhere", async () => {
    await writePackage({ name: "x", files: ["dist"], main: "dist/a.js", module: "dist/b.mjs", typings: "dist/c.d.ts", exports: "./dist/d.js", bin: "dist/e.js" });
    expect(await messages()).toEqual([
      '"main" points to "dist/a.js" which does not exist',
      '"module" points to "dist/b.mjs" which does not exist',
      '"typings" points to "dist/c.d.ts" which does not exist',
      '"exports" points to "./dist/d.js" which does not exist',
      '"bin" points to "dist/e.js" which does not exist',
    ]);
  });

  it("checks types before typings and treats a directory as missing", async () => {
    await writePackage({ name: "x", files: ["dist"], types: "dist", typings: "missing.d.ts" }, ["dist/index.d.ts"]);
    expect(await messages()).toEqual(['"types" points to "dist" which does not exist']);
  });

  it("warns for missing paths anywhere in the exports map, including nested conditions", async () => {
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
      'exports["./a"] points to "./dist/a.js" which does not exist',
      'exports["./b"].import points to "./dist/b.mjs" which does not exist',
      'exports["./b"].require points to "./dist/b.cjs" which does not exist',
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

  it("checks each named bin and skips non-string values", async () => {
    await writePackage({ name: "x", files: ["bin"], bin: { good: "bin/good.js", bad: "bin/bad.js", odd: 42 } }, ["bin/good.js"]);
    expect(await messages()).toEqual(['"bin.bad" points to "bin/bad.js" which does not exist']);
  });
});
