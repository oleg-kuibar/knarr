import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { consola } from "../console.js";
import { withFileLock } from "../lockfile.js";

describe("withFileLock", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "KNARR-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("concurrent locking: two concurrent writes don't corrupt data", async () => {
    const filePath = join(tempDir, "lock-target.json");
    await writeFile(filePath, "0");

    const increment = async () => {
      await withFileLock(filePath, async () => {
        const current = parseInt(await readFile(filePath, "utf-8"), 10);
        // Small delay to increase chance of race condition without lock
        await new Promise((resolve) => setTimeout(resolve, 10));
        await writeFile(filePath, String(current + 1));
      });
    };

    // Run two concurrent increments
    await Promise.all([increment(), increment()]);

    const final = parseInt(await readFile(filePath, "utf-8"), 10);
    expect(final).toBe(2);
  });

  it("lock on non-existent file: creates parent dir and succeeds", async () => {
    const filePath = join(tempDir, "subdir", "new-file.lock");

    const result = await withFileLock(filePath, async () => {
      return "success";
    });

    expect(result).toBe("success");
  });

  it("waits for a long holder past the default budget and never takes over its refreshed lock", async () => {
    const filePath = join(tempDir, "long.lock");
    const events: string[] = [];
    let markHeld = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const holder = withFileLock(filePath, async () => {
      events.push("holder start");
      markHeld();
      await sleep(3500);
      events.push("holder end");
    }, { staleMs: 1000 });
    await held;

    await withFileLock(filePath, async () => {
      events.push("waiter");
    }, { staleMs: 1000, waitMs: 20000 });
    await holder;

    expect(events).toEqual(["holder start", "holder end", "waiter"]);
  }, 30000);

  it("fails once the wait budget runs out", async () => {
    const filePath = join(tempDir, "busy.lock");
    await mkdir(filePath + ".lk");

    await expect(withFileLock(filePath, async () => "never", { waitMs: 300 })).rejects.toThrow(
      "Failed to acquire lock"
    );
  });

  it("says what it waits for when the wait gets long, once", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const filePath = join(tempDir, "held.lock");
    await mkdir(filePath + ".lk");

    await expect(withFileLock(filePath, async () => "never", { waitMs: 3500 })).rejects.toThrow();

    expect(warn.mock.calls).toEqual([[expect.stringContaining(filePath + ".lk")]]);
    warn.mockRestore();
  }, 15000);

  it("takes over a lock left behind by a crashed process", async () => {
    const filePath = join(tempDir, "crashed.lock");
    await mkdir(filePath + ".lk");
    const longAgo = new Date(Date.now() - 120000);
    await utimes(filePath + ".lk", longAgo, longAgo);

    expect(await withFileLock(filePath, async () => "taken", { waitMs: 0 })).toBe("taken");
  });

  it("lets only one of several waiters take over a crashed process's lock at a time", async () => {
    const filePath = join(tempDir, "crashed-race.lock");
    await mkdir(filePath + ".lk");
    const longAgo = new Date(Date.now() - 120000);
    await utimes(filePath + ".lk", longAgo, longAgo);

    let holders = 0;
    let maxHolders = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withFileLock(
          filePath,
          async () => {
            holders++;
            maxHolders = Math.max(maxHolders, holders);
            await sleep(50);
            holders--;
          },
          { waitMs: 10000 }
        )
      )
    );

    expect(maxHolders).toBe(1);
  });

  it("error propagation: errors from fn() are propagated properly", async () => {
    const filePath = join(tempDir, "error-test.lock");

    await expect(
      withFileLock(filePath, async () => {
        throw new Error("intentional failure");
      })
    ).rejects.toThrow("intentional failure");
  });
});
