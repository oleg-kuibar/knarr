import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadKnarrConfig, setKnarrBuildCmdIfMissing } from "../config.js";

let dir: string;
const pkgPath = () => join(dir, "package.json");

async function writeManifest(manifest: object | string): Promise<void> {
  await writeFile(pkgPath(), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "KNARR-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadKnarrConfig", () => {
  it("returns an empty config without package.json, with invalid JSON, or without a knarr key", async () => {
    expect(await loadKnarrConfig(dir)).toEqual({});
    await writeManifest("{ broken");
    expect(await loadKnarrConfig(dir)).toEqual({});
    await writeManifest({ name: "x" });
    expect(await loadKnarrConfig(dir)).toEqual({});
  });

  it("reads every valid field", async () => {
    await writeManifest({
      knarr: { buildCmd: "tsup", watchPatterns: ["src/**", 3, "lib/**"], debounce: 100, cooldown: 250, historyLimit: 4.7, notify: false },
    });
    expect(await loadKnarrConfig(dir)).toEqual({
      buildCmd: "tsup",
      watchPatterns: ["src/**", "lib/**"],
      debounce: 100,
      cooldown: 250,
      historyLimit: 4,
      notify: false,
    });
  });

  it("drops fields with the wrong type and clamps a negative history limit", async () => {
    await writeManifest({
      knarr: { buildCmd: 1, watchPatterns: "src/**", debounce: "100", cooldown: null, historyLimit: -3, notify: "yes" },
    });
    expect(await loadKnarrConfig(dir)).toEqual({ historyLimit: 0 });
  });

  it("ignores non-finite numbers", async () => {
    await writeManifest('{ "knarr": { "debounce": 1e999 } }');
    expect(await loadKnarrConfig(dir)).toEqual({});
  });
});

describe("setKnarrBuildCmdIfMissing", () => {
  it("does nothing without a build command", async () => {
    await writeManifest({ name: "x" });
    expect(await setKnarrBuildCmdIfMissing(pkgPath(), undefined)).toBe(false);
    expect(await setKnarrBuildCmdIfMissing(pkgPath(), "")).toBe(false);
    expect(await readFile(pkgPath(), "utf-8")).toBe('{"name":"x"}');
  });

  it("adds buildCmd next to existing knarr fields, keeping the file's indent", async () => {
    await writeManifest('{\n    "name": "x",\n    "knarr": { "debounce": 50 }\n}\n');
    expect(await setKnarrBuildCmdIfMissing(pkgPath(), "pnpm build")).toBe(true);
    expect(await readFile(pkgPath(), "utf-8")).toBe(
      '{\n    "name": "x",\n    "knarr": {\n        "debounce": 50,\n        "buildCmd": "pnpm build"\n    }\n}\n',
    );
    expect((await loadKnarrConfig(dir)).buildCmd).toBe("pnpm build");
  });

  it("creates the knarr key when absent", async () => {
    await writeManifest({ name: "x" });
    expect(await setKnarrBuildCmdIfMissing(pkgPath(), "tsup")).toBe(true);
    expect(await loadKnarrConfig(dir)).toEqual({ buildCmd: "tsup" });
  });

  it("never overwrites an existing buildCmd", async () => {
    await writeManifest({ knarr: { buildCmd: "make" } });
    expect(await setKnarrBuildCmdIfMissing(pkgPath(), "tsup")).toBe(false);
    expect(await loadKnarrConfig(dir)).toEqual({ buildCmd: "make" });
  });
});
