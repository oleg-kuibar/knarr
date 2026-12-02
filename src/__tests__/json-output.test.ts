import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, type ArgsDef, type CommandDef } from "citty";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consola } from "../utils/console.js";
import { initFlags, setNdjsonOutput } from "../utils/logger.js";
import { output, suppressHumanOutput } from "../utils/output.js";
import { resetMutations } from "../utils/dry-run.js";
import { addPackageToConsumer } from "../commands/add-flow.js";
import { getStorePath } from "../utils/paths.js";
import list from "../commands/list.js";
import restore from "../commands/restore.js";
import update from "../commands/update.js";
import remove from "../commands/remove.js";
import reset from "../commands/reset.js";
import clean from "../commands/clean.js";
import doctor from "../commands/doctor.js";
import status from "../commands/status.js";
import explain from "../commands/explain.js";
import check from "../commands/check.js";
import { assertJsonKeyRule } from "./helpers/json-key-rule.js";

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

async function runJsonResult<T extends ArgsDef>(
  command: CommandDef<T>,
  rawArgs: string[]
): Promise<{ payload: Record<string, unknown>; exitCode: number }> {
  process.argv = ["node", "knarr", ...rawArgs, "--json"];
  initFlags();
  resetMutations();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const previousExitCode = process.exitCode;
  let printed: unknown[];
  let exitCode: number;
  try {
    await inConsumer(() => runCommand(command, { rawArgs }));
    printed = log.mock.calls.map(([line]) => line);
    exitCode = Number(process.exitCode ?? 0);
  } finally {
    log.mockRestore();
    process.exitCode = previousExitCode;
    process.argv = [...originalArgv];
    initFlags();
  }
  expect(printed).toHaveLength(1);
  return {
    payload: JSON.parse(String(printed[0])) as Record<string, unknown>,
    exitCode,
  };
}

async function runJson<T extends ArgsDef>(
  command: CommandDef<T>,
  rawArgs: string[]
): Promise<Record<string, unknown>> {
  return (await runJsonResult(command, rawArgs)).payload;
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
    const notLinked = await runJson(remove, ["test-lib"]);
    await linkTestLib();
    const single = await runJson(remove, ["test-lib"]);
    await linkTestLib();
    const all = await runJson(remove, ["--all", "--yes"]);

    expect(emptyAll).toMatchObject({ removedPackages: [], failedPackages: [] });
    expect(notLinked).toMatchObject({ removedPackages: [], failedPackages: [] });
    expect(single).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
    expect(all).toMatchObject({ removedPackages: ["test-lib"], failedPackages: [] });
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

  it("update reports an unlinked package the same way with and without other links", async () => {
    const withoutLinks = await runJsonResult(update, ["test-lib"]);
    await linkTestLib();
    const withOtherLink = await runJsonResult(update, ["other-lib"]);

    expect(withoutLinks.exitCode).toBe(1);
    expect(withOtherLink.exitCode).toBe(1);
    expect(withoutLinks.payload).toMatchObject({ updated: 0, skipped: 0, missing: 0, failed: 0 });
    expect(withOtherLink.payload).toMatchObject({ updated: 0, skipped: 0, missing: 0, failed: 0 });
    expect(keys(withOtherLink.payload)).toEqual(keys(withoutLinks.payload));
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

describe("every --json key says what it holds", () => {
  it("across the commands that report counts and package lists", async () => {
    await linkTestLib();
    await mkdir(join(getStorePath(), "test-lib@1.0.0.tmp-1-1000000000000"), { recursive: true });

    const documents: [string, Record<string, unknown>][] = [
      ["list", await runJson(list, [])],
      ["list --store", await runJson(list, ["--store"])],
      ["list --history", await runJson(list, ["--history"])],
      ["status", await runJson(status, [])],
      ["explain", await runJson(explain, [])],
      ["check", await runJson(check, [])],
      ["update", await runJson(update, [])],
      ["restore", await runJson(restore, [])],
      ["doctor", await runJson(doctor, [])],
      ["clean", await runJson(clean, ["--yes"])],
      ["remove --all", await runJson(remove, ["--all", "--yes"])],
      ["reset", await runJson(reset, ["--yes"])],
    ];

    for (const [command, document] of documents) {
      assertJsonKeyRule(document, `knarr ${command} --json`);
    }
  });
});

describe("--json keeps stdout to one document", () => {
  function cancelPrompts(): void {
    vi.spyOn(consola, "prompt").mockImplementation(async () => false as never);
  }

  it("remove --all prints the empty shape when the confirm is cancelled", async () => {
    await linkTestLib();
    cancelPrompts();

    expect(await runJson(remove, ["--all"])).toMatchObject({ removedPackages: [], failedPackages: [] });
  });

  it("reset prints the empty shape when the confirm is cancelled", async () => {
    await linkTestLib();
    cancelPrompts();

    expect(await runJson(reset, [])).toMatchObject({ reset: false, removed: 0 });
  });

  it("clean prints the same shape whether the confirm is cancelled or accepted", async () => {
    await mkdir(join(getStorePath(), "test-lib@1.0.0.tmp-1-1000000000000"), { recursive: true });
    cancelPrompts();

    const cancelled = await runJson(clean, []);
    const accepted = await runJson(clean, ["--yes"]);

    expect(cancelled).toMatchObject({ removedEntryCount: 0, removedOrphanCount: 0, reclaimedBytes: 0 });
    expect(accepted).toMatchObject({ removedOrphanCount: 1 });
    expect(keys(accepted)).toEqual(keys(cancelled));
  });

  it("errors and warnings reach stderr while stdout stays empty", () => {
    process.argv = ["node", "knarr", "remove", "--json"];
    initFlags();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    suppressHumanOutput();
    consola.error("remove failed");
    consola.warn("one package could not be removed");
    consola.info("progress noise");
    consola.success("progress noise");

    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("watch mode prints each document as one compact line", () => {
    process.argv = ["node", "knarr", "dev", "--json"];
    initFlags();
    setNdjsonOutput();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    output({ name: "test-lib", consumers: 1 });

    const line = String(log.mock.calls[0]?.[0]);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({ name: "test-lib", consumers: 1 });
  });
});
