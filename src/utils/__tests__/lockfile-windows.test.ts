import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withFileLock } from "../lockfile.js";

const refused = vi.hoisted(() => ({ times: 0, suffix: "" }));

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      if (refused.times > 0 && String(args[0]).endsWith(refused.suffix)) {
        refused.times--;
        throw Object.assign(new Error("EPERM: operation not permitted, mkdir"), { code: "EPERM" });
      }
      return actual.mkdir(...args);
    },
  };
});

const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

describe("withFileLock while another process deletes the lock directory", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "KNARR-lock-"));
    file = join(dir, "state.json");
    setPlatform("win32");
  });

  afterEach(async () => {
    setPlatform(originalPlatform);
    refused.times = 0;
    await rm(dir, { recursive: true, force: true });
  });

  it("waits for the deletion to finish", async () => {
    Object.assign(refused, { times: 3, suffix: ".lk" });

    expect(await withFileLock(file, async () => "held")).toBe("held");
  });

  it("waits for the deletion of a takeover directory to finish", async () => {
    await mkdir(`${file}.lk`);
    const longAgo = new Date(Date.now() - 120_000);
    await utimes(`${file}.lk`, longAgo, longAgo);
    Object.assign(refused, { times: 2, suffix: ".takeover" });

    expect(await withFileLock(file, async () => "taken")).toBe("taken");
  });

  it("reports a directory that stays refused as the permission error it is", async () => {
    Object.assign(refused, { times: Infinity, suffix: ".lk" });

    await expect(withFileLock(file, async () => "never")).rejects.toMatchObject({ code: "EPERM" });
  });

  it("reports a refusal at once outside Windows", async () => {
    setPlatform("linux");
    Object.assign(refused, { times: 1, suffix: ".lk" });

    await expect(withFileLock(file, async () => "never")).rejects.toMatchObject({ code: "EPERM" });
  });
});
