import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type ArgsDef, type CommandDef } from "citty";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consola } from "../utils/console.js";
import { initFlags } from "../utils/logger.js";
import { resetMutations } from "../utils/dry-run.js";
import { addPackageToConsumer } from "../commands/add-flow.js";
import list from "../commands/list.js";
import restore from "../commands/restore.js";
import update from "../commands/update.js";
import remove from "../commands/remove.js";
import reset from "../commands/reset.js";
import doctor from "../commands/doctor.js";

const originalArgv = [...process.argv];
const originalLevel = consola.level;

let knarrHome: string;
let testLib: string;
let testConsumer: string;

beforeEach(async () => {
  knarrHome = await mkdtemp(join(tmpdir(), "KNARR-json-home-"));
  testLib = await mkdtemp(join(tmpdir(), "KNARR-json-lib-"));
  testConsumer = await mkdtemp(join(tmpdir(), "KNARR-json-consumer-"));
  process.env.KNARR_HOME = knarrHome;

  await writeFile(
    join(testLib, "package.json"),
    JSON.stringify({ name: "test-lib", version: "1.0.0", main: "dist/index.js", files: ["dist"] })
  );
  await mkdir(join(testLib, "dist"));
  await writeFile(join(testLib, "dist", "index.js"), "module.exports = 1;");

  await writeFile(join(testConsumer, "package.json"), JSON.stringify({ name: "test-app", version: "1.0.0" }));
  await writeFile(join(testConsumer, "package-lock.json"), "{}");
  await mkdir(join(testConsumer, "node_modules"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.argv = [...originalArgv];
  initFlags();
  resetMutations();
  consola.level = originalLevel;
  delete process.env.KNARR_HOME;
  await rm(knarrHome, { recursive: true, force: true });
  await rm(testLib, { recursive: true, force: true });
  await rm(testConsumer, { recursive: true, force: true });
});

async function inConsumer<T>(run: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  process.chdir(testConsumer);
  try {
    return await run();
  } finally {
    process.chdir(originalCwd);
  }
}

async function linkTestLib(): Promise<void> {
  await inConsumer(() =>
    addPackageToConsumer({ packageArg: "test-lib", from: testLib, skipBuild: true, yes: true, emitOutput: false })
  );
}

async function runJson<T extends ArgsDef>(
  command: CommandDef<T>,
  rawArgs: string[]
): Promise<Record<string, unknown>> {
  process.argv = ["node", "knarr", ...rawArgs, "--json"];
  initFlags();
  resetMutations();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let printed: unknown[];
  try {
    await inConsumer(() => runCommand(command, { rawArgs }));
    printed = log.mock.calls.map(([line]) => line);
  } finally {
    log.mockRestore();
    process.argv = [...originalArgv];
    initFlags();
  }
  expect(printed).toHaveLength(1);
  return JSON.parse(String(printed[0])) as Record<string, unknown>;
}

function keys(payload: Record<string, unknown>): string[] {
  return Object.keys(payload).sort();
}

describe("--json output keeps one shape per command", () => {
  it("list --history", async () => {
    const empty = await runJson(list, ["--history"]);
    await linkTestLib();
    const linked = await runJson(list, ["--history"]);

    expect(empty).toEqual({ history: {} });
    expect(keys(linked)).toEqual(keys(empty));
    expect(linked.history).toHaveProperty("test-lib");
  });

  it("restore", async () => {
    const empty = await runJson(restore, []);
    await linkTestLib();
    const linked = await runJson(restore, []);

    expect(empty).toMatchObject({ restored: 0, failed: 0, failedPackages: [] });
    expect(keys(linked)).toEqual(keys(empty));
    expect(linked).toMatchObject({ restored: 1, failed: 0, failedPackages: [] });
  });

  it("update", async () => {
    const empty = await runJson(update, []);
    await linkTestLib();
    const linked = await runJson(update, []);

    expect(empty).toMatchObject({ updated: 0, skipped: 0, missing: 0, failed: 0 });
    expect(keys(linked)).toEqual(keys(empty));
    expect(linked).toMatchObject({ updated: 0, skipped: 1, missing: 0, failed: 0 });
  });

  it("remove", async () => {
    const emptyAll = await runJson(remove, ["--all", "--yes"]);
    const notLinked = await runJson(remove, ["test-lib", "--force"]);
    await linkTestLib();
    const single = await runJson(remove, ["test-lib"]);
    await linkTestLib();
    const all = await runJson(remove, ["--all", "--yes"]);

    expect(emptyAll).toMatchObject({ removed: [], failed: [] });
    expect(notLinked).toMatchObject({ removed: [], failed: [] });
    expect(single).toMatchObject({ removed: ["test-lib"], failed: [] });
    expect(all).toMatchObject({ removed: ["test-lib"], failed: [] });
    for (const payload of [notLinked, single, all]) {
      expect(keys(payload)).toEqual(keys(emptyAll));
    }
  });

  it("reset", async () => {
    const empty = await runJson(reset, ["--yes"]);
    await linkTestLib();
    const linked = await runJson(reset, ["--yes"]);

    expect(empty).toMatchObject({ reset: false, removed: 0 });
    expect(keys(linked)).toEqual(keys(empty));
    expect(linked).toMatchObject({ reset: true, removed: 1 });
  });

  it("doctor gives every check an unfixableReason", async () => {
    const payload = await runJson(doctor, []);
    const results = payload.results;

    expect(Array.isArray(results) && results.length > 0).toBe(true);
    for (const result of Array.isArray(results) ? results : []) {
      expect(result).toHaveProperty("unfixableReason");
    }
  });
});
