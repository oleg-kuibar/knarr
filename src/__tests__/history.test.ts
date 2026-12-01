import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  captureHistory,
  clearHistory,
  getHistoryEntry,
  listHistory,
  pruneHistory,
  resolveHistoryLimit,
  restoreHistoryEntry,
} from "../core/history.js";
import { getStoreEntryPath, getStoreHistoryPath } from "../utils/paths.js";
import { publishTempDir } from "../core/store.js";
import { exists } from "../utils/fs.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "KNARR-history-"));
  process.env.KNARR_HOME = home;
});

afterEach(async () => {
  delete process.env.KNARR_HOME;
  await rm(home, { recursive: true, force: true });
});

interface BuildSpec {
  buildId?: string;
  publishedAt: string;
  content: string;
}

function metaJson(spec: BuildSpec): string {
  return JSON.stringify({
    schemaVersion: 1,
    contentHash: `sha256v2:${spec.content}`,
    publishedAt: spec.publishedAt,
    sourcePath: "/src/lib",
    ...(spec.buildId ? { buildId: spec.buildId } : {}),
  });
}

async function writeEntryDir(dir: string, spec: BuildSpec): Promise<void> {
  await mkdir(join(dir, "package"), { recursive: true });
  await writeFile(join(dir, "package", "index.js"), spec.content);
  await writeFile(join(dir, ".knarr-meta.json"), metaJson(spec));
}

async function writeCurrent(spec: BuildSpec): Promise<string> {
  const dir = getStoreEntryPath("lib", "1.0.0");
  await writeEntryDir(dir, spec);
  return dir;
}

async function captureBuild(spec: BuildSpec, limit?: number): Promise<void> {
  const aside = await mkdtemp(join(home, "aside-"));
  await writeEntryDir(aside, spec);
  await captureHistory("lib", "1.0.0", aside, limit);
}

describe("captureHistory", () => {
  it("moves the old build into history and lists builds newest first", async () => {
    await captureBuild({ buildId: "aaaa0001", publishedAt: "2026-01-01T00:00:00.000Z", content: "one" });
    await captureBuild({ buildId: "aaaa0002", publishedAt: "2026-01-02T00:00:00.000Z", content: "two" });

    const entries = await listHistory("lib", "1.0.0");
    expect(entries.map((e) => e.buildId)).toEqual(["aaaa0002", "aaaa0001"]);
    const newest = entries[0];
    expect(newest).toBeDefined();
    expect(await readFile(join(newest?.packageDir ?? "", "index.js"), "utf-8")).toBe("two");
  });

  it("skips builds without a buildId or with unreadable metadata", async () => {
    await captureBuild({ publishedAt: "2026-01-01T00:00:00.000Z", content: "legacy" });
    const broken = await mkdtemp(join(home, "broken-"));
    await mkdir(join(broken, "package"), { recursive: true });
    await writeFile(join(broken, ".knarr-meta.json"), "{not json");
    await captureHistory("lib", "1.0.0", broken);

    expect(await listHistory("lib", "1.0.0")).toEqual([]);
    expect(await exists(join(broken, "package"))).toBe(true);
  });

  it("does not overwrite a build already in history", async () => {
    await captureBuild({ buildId: "aaaa0001", publishedAt: "2026-01-01T00:00:00.000Z", content: "first" });
    await captureBuild({ buildId: "aaaa0001", publishedAt: "2026-01-05T00:00:00.000Z", content: "second" });

    const entries = await listHistory("lib", "1.0.0");
    expect(entries).toHaveLength(1);
    expect(await readFile(join(entries[0]?.packageDir ?? "", "index.js"), "utf-8")).toBe("first");
  });

  it("lists builds replaced in the same millisecond newest published first", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-04-01T00:00:00.000Z") });
    try {
      await captureBuild({ buildId: "0000aaa1", publishedAt: "2026-03-01T00:00:00.000Z", content: "old" });
      await captureBuild({ buildId: "bbbb0002", publishedAt: "2026-03-02T00:00:00.000Z", content: "mid" });
      await captureBuild({ buildId: "ffff0003", publishedAt: "2026-03-03T00:00:00.000Z", content: "new" });
    } finally {
      vi.useRealTimers();
    }

    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual([
      "ffff0003",
      "bbbb0002",
      "0000aaa1",
    ]);
  });

  it("ignores a capture directory left behind by an interrupted publish", async () => {
    await captureBuild({ buildId: "abcd0001", publishedAt: "2026-09-01T00:00:00.000Z", content: "kept" });
    const leftover = publishTempDir(join(getStoreHistoryPath("lib", "1.0.0"), "abcd0002"), "tmp");
    await writeEntryDir(leftover, {
      buildId: "abcd0002",
      publishedAt: "2026-09-02T00:00:00.000Z",
      content: "interrupted",
    });

    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual(["abcd0001"]);
    expect(await getHistoryEntry("lib", "1.0.0", "abcd0002")).toBeNull();
  });

  it("prunes history beyond the limit, keeping the newest builds", async () => {
    for (let i = 1; i <= 4; i++) {
      await captureBuild(
        { buildId: `bbbb000${i}`, publishedAt: `2026-02-0${i}T00:00:00.000Z`, content: `v${i}` },
        2
      );
    }

    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual([
      "bbbb0004",
      "bbbb0003",
    ]);
    expect((await readdir(getStoreHistoryPath("lib", "1.0.0"))).sort()).toEqual([
      "bbbb0003",
      "bbbb0004",
    ]);
  });
});

describe("pruneHistory and clearHistory", () => {
  it("returns the number of removed builds and ignores negative limits", async () => {
    for (let i = 1; i <= 3; i++) {
      await captureBuild(
        { buildId: `cccc000${i}`, publishedAt: `2026-03-0${i}T00:00:00.000Z`, content: `v${i}` },
        10
      );
    }

    expect(await pruneHistory("lib", "1.0.0", -1)).toBe(0);
    expect(await pruneHistory("lib", "1.0.0", 5)).toBe(0);
    expect(await pruneHistory("lib", "1.0.0", 1)).toBe(2);
    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual(["cccc0003"]);

    await clearHistory("lib", "1.0.0");
    expect(await exists(getStoreHistoryPath("lib", "1.0.0"))).toBe(false);
    await clearHistory("lib", "1.0.0");
  });

  it("lists nothing for a package without history and skips unreadable entries", async () => {
    expect(await listHistory("lib", "1.0.0")).toEqual([]);

    await captureBuild({ buildId: "dddd0001", publishedAt: "2026-04-01T00:00:00.000Z", content: "ok" });
    await mkdir(join(getStoreHistoryPath("lib", "1.0.0"), "deadbeef"), { recursive: true });

    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual(["dddd0001"]);
    expect(await getHistoryEntry("lib", "1.0.0", "deadbeef")).toBeNull();
  });

  it("defaults the history limit to 3", () => {
    expect(resolveHistoryLimit()).toBe(3);
    expect(resolveHistoryLimit(7)).toBe(7);
  });
});

describe("restoreHistoryEntry", () => {
  it("swaps a history build into the store and keeps the replaced build in history", async () => {
    await captureBuild({ buildId: "eeee0001", publishedAt: "2026-05-01T00:00:00.000Z", content: "old" });
    const current = await writeCurrent({ buildId: "eeee0002", publishedAt: "2026-05-02T00:00:00.000Z", content: "new" });

    const restored = await restoreHistoryEntry("lib", "1.0.0", "eeee0001");

    expect(restored?.buildId).toBe("eeee0001");
    expect(await readFile(join(current, "package", "index.js"), "utf-8")).toBe("old");
    expect(await readFile(join(current, ".knarr-meta.json"), "utf-8")).toContain("eeee0001");
    expect(await readFile(join(current, ".knarr-meta.json"), "utf-8")).not.toContain("replacedAt");
    expect((await listHistory("lib", "1.0.0")).map((e) => e.buildId)).toEqual(["eeee0002"]);
    const historyEntry = await getHistoryEntry("lib", "1.0.0", "eeee0002");
    expect(await readFile(join(historyEntry?.packageDir ?? "", "index.js"), "utf-8")).toBe("new");
    expect((await readdir(join(home, "store"))).filter((n) => n.includes(".restore-old-"))).toEqual([]);
  });

  it("restores into an empty store entry", async () => {
    await captureBuild({ buildId: "ffff0001", publishedAt: "2026-06-01T00:00:00.000Z", content: "only" });

    await restoreHistoryEntry("lib", "1.0.0", "ffff0001");

    const current = getStoreEntryPath("lib", "1.0.0");
    expect(await readFile(join(current, "package", "index.js"), "utf-8")).toBe("only");
    expect(await listHistory("lib", "1.0.0")).toEqual([]);
  });

  it("returns null for an unknown build", async () => {
    expect(await restoreHistoryEntry("lib", "1.0.0", "0000beef")).toBeNull();
  });

  it("refuses a history entry whose package directory is missing", async () => {
    await captureBuild({ buildId: "abab0001", publishedAt: "2026-07-01T00:00:00.000Z", content: "x" });
    const entry = await getHistoryEntry("lib", "1.0.0", "abab0001");
    await rm(entry?.packageDir ?? "", { recursive: true, force: true });
    const current = await writeCurrent({ buildId: "abab0002", publishedAt: "2026-07-02T00:00:00.000Z", content: "live" });

    await expect(restoreHistoryEntry("lib", "1.0.0", "abab0001")).rejects.toThrow(
      "missing its package directory"
    );
    expect(await readFile(join(current, "package", "index.js"), "utf-8")).toBe("live");
  });

  it("puts both builds back when the swap fails midway", async () => {
    await captureBuild({ buildId: "acac0001", publishedAt: "2026-08-01T00:00:00.000Z", content: "history" });
    const current = getStoreEntryPath("lib", "1.0.0");
    await mkdir(join(current, "package"), { recursive: true });
    await writeFile(join(current, "package", "index.js"), "live");
    await mkdir(join(current, ".knarr-meta.json"), { recursive: true });

    await expect(restoreHistoryEntry("lib", "1.0.0", "acac0001")).rejects.toThrow();

    expect(await readFile(join(current, "package", "index.js"), "utf-8")).toBe("live");
    const entry = await getHistoryEntry("lib", "1.0.0", "acac0001");
    expect(await readFile(join(entry?.packageDir ?? "", "index.js"), "utf-8")).toBe("history");
    expect((await readdir(join(home, "store"))).filter((n) => n.includes(".restore-old-"))).toEqual([]);
  });
});
