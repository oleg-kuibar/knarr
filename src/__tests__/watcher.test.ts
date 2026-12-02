/**
 * Real-filesystem tests for startWatcher (no chokidar mocks), so watcher
 * dependency upgrades are caught by the suite instead of by users.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runBuildCommand, startWatcher } from "../core/watcher.js";
import { consola } from "../utils/console.js";

/** Wait until a counter stops changing for `quietMs`, then return it. */
async function settle(read: () => number, quietMs = 700, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  for (;;) {
    await new Promise((r) => setTimeout(r, quietMs));
    const now = read();
    if (now === last || Date.now() > deadline) return now;
    last = now;
  }
}

describe("startWatcher (real filesystem)", () => {
  let dir: string;
  let handle: { close: () => Promise<void> } | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "KNARR-watcher-"));
    await mkdir(join(dir, "src", "node_modules"), { recursive: true });
    await writeFile(join(dir, "src", "index.ts"), "export const v = 0;\n");
    for (const level of ["info", "warn", "error", "start", "success"] as const) {
      vi.spyOn(consola, level).mockImplementation(() => {});
    }
  });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("debounces a burst of source changes into one onChange call", async () => {
    let calls = 0;
    handle = await startWatcher(
      dir,
      { patterns: ["src"], debounce: 300, cooldown: 0 },
      async () => {
        calls++;
      }
    );

    // The watcher may still be scanning; keep writing until the first event lands.
    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "src", "index.ts"), `export const v = ${++n};\n`);
        expect(calls).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 1000 }
    );

    const settled = await settle(() => calls, 1500);
    // A rapid burst well inside the debounce window must coalesce.
    for (let i = 0; i < 5; i++) {
      await writeFile(join(dir, "src", `burst-${i}.ts`), `export const b = ${i};\n`);
    }
    await vi.waitFor(() => expect(calls).toBe(settled + 1), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 1000));
    expect(calls).toBe(settled + 1);
  });

  it("ignores changes under node_modules and stops after close()", async () => {
    let calls = 0;
    handle = await startWatcher(
      dir,
      { patterns: ["src"], debounce: 50, cooldown: 0 },
      async () => {
        calls++;
      }
    );

    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "src", "index.ts"), `export const v = ${++n};\n`);
        expect(calls).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 400 }
    );
    // Late events from the priming writes can still arrive under load.
    const before = await settle(() => calls);

    await writeFile(join(dir, "src", "node_modules", "dep.js"), "module.exports = 1;\n");
    await new Promise((r) => setTimeout(r, 800));
    expect(calls).toBe(before);

    await handle.close();
    handle = null;
    await writeFile(join(dir, "src", "index.ts"), "export const v = 'closed';\n");
    await new Promise((r) => setTimeout(r, 500));
    expect(calls).toBe(before);
  });

  async function primeUntilFirstCall(read: () => number): Promise<number> {
    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "src", "index.ts"), `export const v = ${++n};\n`);
        expect(read()).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 400 }
    );
    return settle(read);
  }

  it("runs the build command before each push and skips the push when the build fails", async () => {
    await writeFile(
      join(dir, "build.cjs"),
      "const fs = require('node:fs');\nfs.appendFileSync('built.log', 'x');\nprocess.exit(fs.existsSync('fail') ? 1 : 0);\n"
    );
    const builds = async (): Promise<number> =>
      (await readFile(join(dir, "built.log"), "utf-8").catch(() => "")).length;
    let pushes = 0;
    handle = await startWatcher(
      dir,
      { patterns: ["src"], buildCmd: "node build.cjs", debounce: 50, cooldown: 0, label: "lib" },
      async () => {
        pushes++;
      }
    );

    const settledPushes = await primeUntilFirstCall(() => pushes);
    expect(await builds()).toBeGreaterThanOrEqual(settledPushes);

    await writeFile(join(dir, "fail"), "");
    const buildsBefore = await builds();
    await writeFile(join(dir, "src", "index.ts"), "export const v = 'broken';\n");
    await vi.waitFor(async () => expect(await builds()).toBeGreaterThan(buildsBefore), { timeout: 10_000 });
    await settle(() => pushes);

    expect(pushes).toBe(settledPushes);
    expect(consola.warn).toHaveBeenCalledWith(
      expect.stringContaining("lib: Build failed (see output above), skipping push")
    );
  });

  it("keeps watching after a push throws", async () => {
    let calls = 0;
    handle = await startWatcher(dir, { patterns: ["src"], debounce: 50, cooldown: 0 }, async () => {
      calls++;
      throw new Error("consumer locked");
    });

    const settled = await primeUntilFirstCall(() => calls);
    expect(consola.error).toHaveBeenCalledWith("Push failed: consumer locked");

    await writeFile(join(dir, "src", "again.ts"), "export const a = 1;\n");
    await vi.waitFor(() => expect(calls).toBeGreaterThan(settled), { timeout: 10_000 });
  });

  it("pushes again for changes saved while a push was running", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    handle = await startWatcher(dir, { patterns: ["src"], debounce: 50, cooldown: 100 }, async () => {
      calls++;
      if (calls === 1) await gate;
    });

    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "src", "index.ts"), `export const v = ${++n};\n`);
        expect(calls).toBe(1);
      },
      { timeout: 10_000, interval: 400 }
    );
    await writeFile(join(dir, "src", "during.ts"), "export const d = 1;\n");
    await new Promise((r) => setTimeout(r, 500));
    expect(calls).toBe(1);

    release();
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 10_000 });
  });

  it("runs a change that lands inside the cooldown once the cooldown ends", async () => {
    let calls = 0;
    handle = await startWatcher(dir, { patterns: ["src"], debounce: 20, cooldown: 300 }, async () => {
      calls++;
    });

    const settled = await primeUntilFirstCall(() => calls);
    await writeFile(join(dir, "src", "one.ts"), "export const o = 1;\n");
    await vi.waitFor(() => expect(calls).toBeGreaterThan(settled), { timeout: 10_000 });
    const afterFirst = calls;
    await writeFile(join(dir, "src", "two.ts"), "export const t = 2;\n");

    await vi.waitFor(() => expect(calls).toBeGreaterThan(afterFirst), { timeout: 10_000 });
  });

  it("polls for changes and removals inside a WebContainer", async () => {
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    let calls = 0;
    try {
      handle = await startWatcher(dir, { patterns: ["src"], debounce: 50, cooldown: 0 }, async () => {
        calls++;
      });
    } finally {
      Reflect.deleteProperty(process.versions, "webcontainer");
    }

    const settled = await primeUntilFirstCall(() => calls);
    await rm(join(dir, "src", "index.ts"));

    await vi.waitFor(() => expect(calls).toBeGreaterThan(settled), { timeout: 10_000 });
  });

  it("pushes for a change matching a glob watch pattern", async () => {
    await mkdir(join(dir, "dist", "nested"), { recursive: true });
    await writeFile(join(dir, "dist", "nested", "index.js"), "module.exports = 0;\n");
    let calls = 0;
    handle = await startWatcher(
      dir,
      { patterns: ["dist/**/*.js"], debounce: 50, cooldown: 0 },
      async () => {
        calls++;
      }
    );

    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "dist", "nested", "index.js"), `module.exports = ${++n};\n`);
        expect(calls).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 400 }
    );
  });

  it("pushes for a change matching a package-root glob watch pattern", async () => {
    await writeFile(join(dir, "bundle.js"), "module.exports = 0;\n");
    let calls = 0;
    handle = await startWatcher(
      dir,
      { patterns: ["*.js"], debounce: 50, cooldown: 0 },
      async () => {
        calls++;
      }
    );

    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "bundle.js"), `module.exports = ${++n};\n`);
        expect(calls).toBeGreaterThan(0);
      },
      { timeout: 10_000, interval: 400 }
    );
  });

  it("leaves no build process running after close()", async () => {
    await writeFile(
      join(dir, "build.cjs"),
      [
        "const { writeFileSync } = require('node:fs');",
        "writeFileSync('build-started', 'yes');",
        "setTimeout(() => writeFileSync('build-outlived-close', 'yes'), 3000);",
      ].join("\n")
    );
    const marker = (name: string) => readFile(join(dir, name), "utf-8").catch(() => null);

    handle = await startWatcher(
      dir,
      { patterns: ["src"], buildCmd: "node build.cjs", debounce: 50, cooldown: 0 },
      async () => {}
    );

    let n = 0;
    await vi.waitFor(
      async () => {
        await writeFile(join(dir, "src", "index.ts"), `export const v = ${++n};\n`);
        expect(await marker("build-started")).toBe("yes");
      },
      { timeout: 10_000, interval: 400 }
    );

    await handle.close();
    handle = null;
    await new Promise((r) => setTimeout(r, 4000));

    expect(await marker("build-outlived-close")).toBeNull();
  }, 30_000);

  it("leaves another build running when a watcher closes", async () => {
    const other = await mkdtemp(join(tmpdir(), "KNARR-watcher-other-"));
    await writeFile(join(dir, "slow.cjs"), "setTimeout(() => {}, 1500);");
    try {
      const build = runBuildCommand("node slow.cjs", dir);
      const watcher = await startWatcher(other, { patterns: ["src"] }, async () => {});
      await watcher.close();

      expect(await build).toBe(true);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("runBuildCommand", () => {
  beforeEach(() => {
    for (const level of ["start", "success", "error"] as const) {
      vi.spyOn(consola, level).mockImplementation(() => {});
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves with whether the command exited cleanly", async () => {
    expect(await runBuildCommand('node -e "process.exit(0)"', process.cwd())).toBe(true);
    expect(await runBuildCommand('node -e "process.exit(2)"', process.cwd(), "lib")).toBe(false);
    expect(consola.error).toHaveBeenCalledWith("lib: Build failed with code 2");
  });

  it("resolves false when the command cannot start", async () => {
    const missing = join(tmpdir(), "KNARR-watcher-missing-cwd", "nope");

    expect(await runBuildCommand("node -v", missing)).toBe(false);
  });
});
