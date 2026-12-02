import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { basename } from "node:path";
import { rm } from "node:fs/promises";
import type { PushSummary } from "../core/push-engine.js";
import type { WatchOptions } from "../types.js";
import { consola } from "../utils/console.js";
import { createWorkspace } from "./helpers/workspace.js";
import type { WorkspacePackageSpec } from "./helpers/workspace.js";

interface FakeWatcher {
  dir: string;
  options: WatchOptions;
  onChange: () => Promise<void>;
  closed: boolean;
  closeError?: Error;
}

const mocks = vi.hoisted(() => ({
  doPush: vi.fn<(dir: string) => Promise<PushSummary>>(),
  runBuild: vi.fn<(cwd: string) => Promise<boolean>>(),
  stopBuild: vi.fn<(cwd: string) => void>(),
  watchers: new Map<string, FakeWatcher>(),
}));

vi.mock("../core/push-engine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/push-engine.js")>();
  return { ...actual, doPush: mocks.doPush };
});

vi.mock("../core/watcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/watcher.js")>();
  return {
    ...actual,
    startBuild: (_cmd: string, cwd: string) => ({
      succeeded: mocks.runBuild(cwd),
      stop: async () => mocks.stopBuild(cwd),
    }),
    startWatcher: async (dir: string, options: WatchOptions, onChange: () => Promise<void>) => {
      const watcher: FakeWatcher = { dir, options, onChange, closed: false };
      mocks.watchers.set(options.label ?? basename(dir), watcher);
      return {
        close: async () => {
          watcher.closed = true;
          if (watcher.closeError) throw watcher.closeError;
        },
      };
    },
  };
});

const { WatchOrchestrator } = await import("../core/watch-orchestrator.js");
const { startMultiWatchMode } = await import("../core/push-engine.js");

let root: string | null = null;
let pushed: string[];
let built: string[];
let signalBaseline: Map<NodeJS.Signals, Function[]>;
const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

beforeEach(() => {
  signalBaseline = new Map(signals.map((signal) => [signal, process.rawListeners(signal)]));
  pushed = [];
  built = [];
  mocks.watchers.clear();
  mocks.doPush.mockReset();
  mocks.doPush.mockImplementation(async (dir) => {
    pushed.push(basename(dir));
    return pushSummary(basename(dir));
  });
  mocks.runBuild.mockReset();
  mocks.runBuild.mockImplementation(async (cwd) => {
    built.push(basename(cwd));
    return true;
  });
  for (const level of ["info", "warn", "error", "success"] as const) {
    vi.spyOn(consola, level).mockImplementation(() => {});
  }
});

afterEach(async () => {
  for (const signal of signals) {
    const baseline = signalBaseline.get(signal) ?? [];
    for (const listener of process.rawListeners(signal)) {
      if (baseline.includes(listener)) continue;
      process.removeListener(signal, listener as NodeJS.SignalsListener);
      if (signal === "SIGINT") (listener as NodeJS.SignalsListener)(signal);
    }
  }
  vi.restoreAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

const chain: WorkspacePackageSpec[] = [
  { name: "a" },
  { name: "b", dependencies: { a: "workspace:*" } },
  { name: "c", dependencies: { b: "workspace:*" } },
  { name: "d" },
];

async function startWatching(
  specs: WorkspacePackageSpec[],
  cascade = true,
  args: Record<string, string | boolean> = { build: "node build.cjs" }
): Promise<{ running: Promise<void> }> {
  root = await createWorkspace(specs);
  const running = new WatchOrchestrator(cascade).start(root, args, {});
  const publishable = specs.filter((s) => !s.private).length;
  await vi.waitFor(() => expect(mocks.watchers.size).toBe(publishable));
  return { running };
}

function watcherFor(name: string): FakeWatcher {
  const watcher = mocks.watchers.get(name);
  if (!watcher) throw new Error(`no watcher for ${name}`);
  return watcher;
}

describe("WatchOrchestrator", () => {
  it("pushes the changed package, then rebuilds and pushes its dependents in dependency order", async () => {
    await startWatching(chain);

    await watcherFor("a").onChange();

    expect(pushed).toEqual(["a", "b", "c"]);
    expect(built).toEqual(["a", "b", "c"]);
  });

  it("rebuilds every transitive dependent once, in topological order", async () => {
    await startWatching([
      { name: "core" },
      { name: "ui", dependencies: { core: "workspace:*", utils: "workspace:*" } },
      { name: "utils", dependencies: { core: "workspace:*" } },
    ]);

    await watcherFor("core").onChange();

    expect(pushed).toEqual(["core", "utils", "ui"]);
    expect(built).toEqual(["core", "utils", "ui"]);
  });

  it("leaves a busy dependent's dependents to that dependent's own follow-up rebuild", async () => {
    await startWatching(chain);
    let release: () => void = () => {};
    mocks.doPush.mockImplementationOnce(async (dir) => {
      pushed.push(basename(dir));
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return pushSummary(basename(dir));
    });

    const busyB = watcherFor("b").onChange();
    await vi.waitFor(() => expect(pushed).toEqual(["b"]));
    await watcherFor("a").onChange();
    expect(pushed).toEqual(["b", "a"]);

    release();
    await busyB;

    expect(pushed).toEqual(["b", "a", "c", "b", "c"]);
    expect(built).toEqual(["b", "a", "c", "b", "c"]);
  });

  it("pushes only the changed package when cascade is off", async () => {
    root = await createWorkspace(chain);
    const workspaceRoot = root;
    void startMultiWatchMode(workspaceRoot, { build: "node build.cjs", cascade: false }, {});
    await vi.waitFor(() => expect(mocks.watchers.size).toBe(4));

    await watcherFor("a").onChange();

    expect(pushed).toEqual(["a"]);
    expect(built).toEqual(["a"]);
  });

  it("stops the cascade at a dependent whose build fails", async () => {
    await startWatching(chain);
    mocks.runBuild.mockImplementation(async (cwd) => {
      built.push(basename(cwd));
      return basename(cwd) !== "b";
    });

    await watcherFor("a").onChange();

    expect(pushed).toEqual(["a"]);
    expect(built).toEqual(["a", "b"]);
  });

  it("keeps the last push of a package whose own build fails, and its dependents", async () => {
    await startWatching(chain);
    mocks.runBuild.mockResolvedValue(false);

    await watcherFor("a").onChange();

    expect(pushed).toEqual([]);
    expect(consola.warn).toHaveBeenCalledWith(expect.stringContaining("Consumers keep the last pushed build"));
  });

  it("does not build a package again while the cascade builds it", async () => {
    await startWatching(chain);
    let release: () => void = () => {};
    let building = 0;
    let concurrent = 0;
    mocks.runBuild.mockImplementation(async (cwd) => {
      built.push(basename(cwd));
      if (basename(cwd) !== "b") return true;
      building += 1;
      concurrent = Math.max(concurrent, building);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      building -= 1;
      return true;
    });

    const cascade = watcherFor("a").onChange();
    await vi.waitFor(() => expect(built).toEqual(["a", "b"]));
    await watcherFor("b").onChange();
    release();
    await vi.waitFor(() => expect(built).toEqual(["a", "b", "b"]));
    release();
    await cascade;

    expect(concurrent).toBe(1);
    expect(pushed.at(-1)).toBe("c");
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("stops a running build on %s and does not push it", async (signal) => {
    const { running } = await startWatching(chain);
    let finish: (success: boolean) => void = () => {};
    mocks.runBuild.mockImplementation((cwd) => {
      built.push(basename(cwd));
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    mocks.stopBuild.mockImplementation(() => finish(false));

    const change = watcherFor("a").onChange();
    await vi.waitFor(() => expect(built).toEqual(["a"]));
    expect(process.listenerCount(signal)).toBeGreaterThan(signalBaseline.get(signal)?.length ?? 0);
    process.emit(signal);
    await running;
    await change;

    expect(pushed).toEqual([]);
    expect(consola.warn).not.toHaveBeenCalled();
  });

  it("does not cascade after a push that failed for some consumers", async () => {
    await startWatching(chain);
    mocks.doPush.mockImplementation(async (dir) => {
      pushed.push(basename(dir));
      return pushSummary(basename(dir), 1);
    });

    await expect(watcherFor("a").onChange()).rejects.toThrow("Push for a failed for 1 consumer(s)");

    expect(pushed).toEqual(["a"]);
    expect(built).toEqual(["a"]);
  });

  it("reports a dependent's push error without rebuilding further dependents", async () => {
    await startWatching(chain);
    mocks.doPush.mockImplementation(async (dir) => {
      pushed.push(basename(dir));
      if (basename(dir) === "b") throw new Error("disk full");
      return pushSummary(basename(dir));
    });

    await watcherFor("a").onChange();

    expect(pushed).toEqual(["a", "b"]);
    expect(consola.warn).toHaveBeenCalledWith("[cascade] Push failed for b: disk full");
  });

  it("coalesces changes that arrive during a build into one follow-up rebuild", async () => {
    await startWatching(chain, false);
    let release: () => void = () => {};
    mocks.doPush.mockImplementationOnce(async (dir) => {
      pushed.push(basename(dir));
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return pushSummary(basename(dir));
    });

    const first = watcherFor("a").onChange();
    await vi.waitFor(() => expect(pushed).toEqual(["a"]));
    await watcherFor("a").onChange();
    await watcherFor("a").onChange();
    expect(pushed).toEqual(["a"]);

    release();
    await first;

    expect(pushed).toEqual(["a", "a"]);
    expect(built).toEqual(["a", "a"]);
  });

  it("cascades through optional, peer and private dependencies", async () => {
    await startWatching([
      { name: "core" },
      { name: "opt", optionalDependencies: { core: "workspace:*" } },
      { name: "peer", peerDependencies: { core: "workspace:*" } },
      { name: "glue", private: true, dependencies: { core: "workspace:*" } },
      { name: "via-glue", dependencies: { glue: "workspace:*" } },
      { name: "unrelated" },
    ]);

    await watcherFor("core").onChange();

    expect(pushed[0]).toBe("core");
    expect([...pushed].sort()).toEqual(["core", "opt", "peer", "via-glue"]);
  });

  it("watches packages whose peer dependency points back at a dependent, or that list themselves", async () => {
    await startWatching([
      { name: "host", devDependencies: { plugin: "workspace:*", host: "workspace:*" } },
      { name: "plugin", peerDependencies: { host: "workspace:*" } },
    ]);

    await watcherFor("plugin").onChange();

    expect(pushed).toEqual(["plugin", "host"]);
  });

  it("passes each package's watch settings to its watcher", async () => {
    await startWatching(
      [
        { name: "a", knarr: { cooldown: 900, debounce: 50, notify: true } },
        { name: "b" },
      ],
      true,
      { build: "node build.cjs", debounce: "250", cooldown: "600" }
    );

    expect(watcherFor("a").options).toMatchObject({
      debounce: 250,
      cooldown: 600,
      notify: true,
      label: "a",
    });
    expect(watcherFor("b").options).toMatchObject({ cooldown: 600, notify: false, label: "b" });
  });

  it("skips private packages", async () => {
    await startWatching([{ name: "a" }, { name: "internal", private: true }]);

    expect([...mocks.watchers.keys()]).toEqual(["a"]);
    expect(consola.info).toHaveBeenCalledWith("Skipping 1 private workspace package(s)");
  });

  it("returns without watching when no package is publishable", async () => {
    root = await createWorkspace([{ name: "internal", private: true }]);

    await new WatchOrchestrator(true).start(root, { build: "node build.cjs" }, {});

    expect(mocks.watchers.size).toBe(0);
    expect(consola.warn).toHaveBeenCalledWith("No publishable workspace packages found");
  });

  it("refuses to watch a workspace with a dependency cycle", async () => {
    root = await createWorkspace([
      { name: "a", dependencies: { b: "workspace:*" } },
      { name: "b", dependencies: { a: "workspace:*" } },
    ]);

    await expect(
      new WatchOrchestrator(true).start(root, { build: "node build.cjs" }, {})
    ).rejects.toThrow(/Dependency cycle detected/);

    expect(mocks.watchers.size).toBe(0);
    expect(consola.error).not.toHaveBeenCalled();
  });

  it("closes every watcher on SIGINT and resolves even when one close fails", async () => {
    const { running } = await startWatching(chain);
    watcherFor("b").closeError = new Error("busy");

    process.emit("SIGINT");
    await running;

    expect([...mocks.watchers.values()].every((w) => w.closed)).toBe(true);
    expect(consola.warn).toHaveBeenCalledWith("Watchers did not close cleanly: busy");
  });
});

function pushSummary(name: string, failedConsumerCount = 0): PushSummary {
  return {
    event: "push",
    name,
    version: "1.0.0",
    buildId: "build",
    noChange: false,
    skippedReason: null,
    consumerCount: 1,
    updatedConsumerCount: 1 - failedConsumerCount,
    failedConsumerCount,
    skippedConsumerCount: 0,
    copied: 0,
    removed: 0,
    skipped: 0,
    binLinkCount: 0,
    cacheInvalidationCount: 0,
    elapsed: 0,
    consumerResults: [],
  };
}
