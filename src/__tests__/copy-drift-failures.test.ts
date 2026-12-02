import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import doctorCommand from "../commands/doctor.js";
import explainCommand from "../commands/explain.js";
import statusCommand from "../commands/status.js";
import { breakInstalledCopy, createSandbox, destroySandbox, linkLibWithCli, runCli, type Sandbox } from "./helpers/cli.js";

const unreadable = vi.hoisted(() => ({ armed: false }));
const storeSwap = vi.hoisted(() => ({ armed: false, reads: 0 }));

vi.mock("../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/fs.js")>();
  return {
    ...actual,
    diffTrees: async (...args: Parameters<typeof actual.diffTrees>) => {
      if (unreadable.armed) {
        throw Object.assign(new Error("EACCES: permission denied, scandir 'dist/private'"), { code: "EACCES" });
      }
      return actual.diffTrees(...args);
    },
  };
});

vi.mock("../core/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/store.js")>();
  return {
    ...actual,
    getStoreEntry: async (name: string, version: string) => {
      const entry = await actual.getStoreEntry(name, version);
      if (!storeSwap.armed || !entry) return entry;
      storeSwap.reads++;
      return storeSwap.reads === 1 ? entry : { ...entry, meta: { ...entry.meta, contentHash: "republished" } };
    },
  };
});

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
  await linkLibWithCli(sb);
  await breakInstalledCopy(sb);
});

afterEach(async () => {
  unreadable.armed = false;
  storeSwap.armed = false;
  storeSwap.reads = 0;
  await destroySandbox(sb);
});

const cannotCompare = "cannot compare with the store: EACCES: permission denied, scandir 'dist/private'";

describe("when the copy cannot be compared with the store", () => {
  beforeEach(() => {
    unreadable.armed = true;
  });

  it("doctor still prints its report and names the error", async () => {
    const run = await runCli(doctorCommand, [], { cwd: sb.consumer });
    const checks: { name: string; status: string; message: string }[] = run.json.results;
    expect(checks.find((c) => c.name === "node_modules: test-lib")).toMatchObject({
      status: "warn",
      message: "Cannot compare with the store: EACCES: permission denied, scandir 'dist/private'",
    });
    expect(checks.some((c) => c.name === "Package manager")).toBe(true);
  });

  it("explain still explains the package and names the error", async () => {
    const run = await runCli(explainCommand, ["test-lib"], { cwd: sb.consumer });
    expect(run.json.packages[0]).toMatchObject({
      status: "warn",
      issues: [cannotCompare],
      suggestedAction: "Make the store entry and node_modules copy readable, then run 'knarr explain' again.",
    });
  });

  it("status reports the comparison error rather than an unresolved target", async () => {
    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(run.json.packages[0].issues).toEqual([cannotCompare]);
  });
});

describe("when the store entry is republished during the comparison", () => {
  beforeEach(() => {
    storeSwap.armed = true;
  });

  it("status does not report the copy as differing", async () => {
    const run = await runCli(statusCommand, [], { cwd: sb.consumer });
    expect(storeSwap.reads).toBe(2);
    expect(run.json.packages[0].issues).toEqual([]);
  });
});
