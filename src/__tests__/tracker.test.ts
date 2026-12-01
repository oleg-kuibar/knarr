import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "../utils/fs.js";
import { normalizePath } from "../utils/paths.js";

let knarrHome: string;
let consumer: string;
let registryPath: string;

beforeEach(async () => {
  knarrHome = await mkdtemp(join(tmpdir(), "knarr-tracker-"));
  consumer = await mkdtemp(join(tmpdir(), "knarr-tracker-consumer-"));
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
  registryPath = join(knarrHome, "consumers.json");
  process.env.KNARR_HOME = knarrHome;
});

afterEach(async () => {
  delete process.env.KNARR_HOME;
  await rm(knarrHome, { recursive: true, force: true });
  await rm(consumer, { recursive: true, force: true });
});

describe("corrupt consumers registry", () => {
  it("refuses to register over an invalid registry", async () => {
    const { registerConsumer } = await import("../core/tracker.js");
    const corrupt = '{"a":["/x"],"b":5}';
    await writeFile(registryPath, corrupt);

    await expect(registerConsumer("foo", consumer)).rejects.toThrow(/corrupt/);
    expect(await readFile(registryPath, "utf-8")).toBe(corrupt);
  });

  it("treats an array registry as corrupt", async () => {
    const { registerConsumer } = await import("../core/tracker.js");
    await writeFile(registryPath, "[]");

    await expect(registerConsumer("foo", consumer)).rejects.toThrow(/corrupt/);
  });

  it("makes clean delete nothing", async () => {
    const cleanCommand = await import("../commands/clean.js");
    await writeFile(registryPath, '{"a":["/x"],"b":5}');
    const entryDir = join(knarrHome, "store", "foo@1.0.0");
    await mkdir(join(entryDir, "package"), { recursive: true });
    await writeFile(
      join(entryDir, ".knarr-meta.json"),
      JSON.stringify({
        contentHash: "sha256:abc",
        publishedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        sourcePath: "/src/foo",
      })
    );

    await expect(cleanCommand.default.run?.({ args: { yes: true } } as any)).rejects.toThrow(/corrupt/);
    expect(await exists(entryDir)).toBe(true);
    expect(await readFile(registryPath, "utf-8")).toBe('{"a":["/x"],"b":5}');
  });

  it("makes doctor fail the global registry check", async () => {
    const { runDoctorDiagnostics } = await import("../commands/doctor.js");
    await writeFile(registryPath, "[]");

    const result = await runDoctorDiagnostics(consumer);

    const check = result.results.find((r) => r.name === "Global registry");
    expect(check?.status).toBe("fail");
    expect(check?.unfixableReason).toContain("consumers.json");
  });
});

describe("consumers registry keys", () => {
  it("registers a package named like an Object.prototype member", async () => {
    const { registerConsumer, getConsumers } = await import("../core/tracker.js");

    await registerConsumer("constructor", consumer);

    expect(await getConsumers("constructor")).toEqual([normalizePath(consumer)]);
  });
});

describe("consumer paths that differ only by case", () => {
  const originalPlatform = process.platform;

  const setPlatform = (platform: string) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  };

  afterEach(() => {
    setPlatform(originalPlatform);
  });

  it("registers a consumer once on win32", async () => {
    setPlatform("win32");
    const { registerConsumer, getConsumers } = await import("../core/tracker.js");

    await registerConsumer("my-lib", consumer);
    await registerConsumer("my-lib", consumer.toUpperCase());

    expect(await getConsumers("my-lib")).toEqual([normalizePath(consumer)]);
  });

  it("unregisters a consumer written in another case on win32", async () => {
    setPlatform("win32");
    const { registerConsumer, unregisterConsumer, getConsumers } = await import("../core/tracker.js");

    await registerConsumer("my-lib", consumer);
    await unregisterConsumer("my-lib", consumer.toUpperCase());

    expect(await getConsumers("my-lib")).toEqual([]);
  });

  it("keeps both registrations on a case-sensitive platform", async () => {
    setPlatform("linux");
    const { registerConsumer, getConsumers } = await import("../core/tracker.js");

    await registerConsumer("my-lib", consumer);
    await registerConsumer("my-lib", consumer.toUpperCase());

    expect(await getConsumers("my-lib")).toHaveLength(2);
  });
});

describe("consumer state keys", () => {
  it("does not report a link for a package named like an Object.prototype member", async () => {
    const { readConsumerState } = await import("../core/tracker.js");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    await writeFile(join(consumer, ".knarr", "state.json"), JSON.stringify({ version: "1", links: {} }));

    const { state } = await readConsumerState(consumer);
    expect(state.links["constructor"]).toBeUndefined();
    expect(state.links["toString"]).toBeUndefined();
  });
});

describe("state holding a link Knarr cannot resolve", () => {
  const validEntry = {
    version: "1.0.0",
    contentHash: "sha256:abc",
    linkedAt: "2026-01-01T00:00:00.000Z",
    sourcePath: "/src/my-lib",
    backupExists: true,
    packageManager: "npm",
  } as const;

  it("refuses to write over it, so the dropped link's backup survives", async () => {
    const { addLink } = await import("../core/tracker.js");
    const statePath = join(consumer, ".knarr", "state.json");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    const original = JSON.stringify({
      version: "1",
      links: { "good-lib": validEntry, "odd-lib": { ...validEntry, version: "not-semver" } },
    });
    await writeFile(statePath, original);

    await expect(addLink(consumer, "third-lib", validEntry)).rejects.toThrow(
      /holds entries Knarr cannot use/
    );
    expect(await readFile(statePath, "utf-8")).toBe(original);
  });

  it("still reports the links it can resolve", async () => {
    const { readConsumerState } = await import("../core/tracker.js");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    await writeFile(
      join(consumer, ".knarr", "state.json"),
      JSON.stringify({
        version: "1",
        links: { "good-lib": validEntry, "odd-lib": { ...validEntry, version: "not-semver" } },
      })
    );

    const { state } = await readConsumerState(consumer);

    expect(Object.keys(state.links)).toEqual(["good-lib"]);
  });
});

describe("corrupt consumer state", () => {
  it("auto-init refuses to overwrite it instead of wiping the links", async () => {
    const { ensureConsumerInit } = await import("../utils/init-helpers.js");
    const statePath = join(consumer, ".knarr", "state.json");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    const corrupt = '{"version":"1","links":{"my-lib":{"version":';
    await writeFile(statePath, corrupt);

    await expect(ensureConsumerInit(consumer, "npm")).rejects.toThrow(/corrupt/);
    expect(await readFile(statePath, "utf-8")).toBe(corrupt);
  });

  it("does not rewrite state that is already initialized", async () => {
    const { ensureConsumerInit } = await import("../utils/init-helpers.js");
    const statePath = join(consumer, ".knarr", "state.json");
    await mkdir(join(consumer, ".knarr"), { recursive: true });
    const state = JSON.stringify({ version: "1", packageManager: "npm", role: "consumer", links: {} });
    await writeFile(statePath, state);

    await ensureConsumerInit(consumer, "npm");
    expect(await readFile(statePath, "utf-8")).toBe(state);
  });
});
