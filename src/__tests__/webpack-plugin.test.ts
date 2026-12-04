import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Configuration, Stats } from "webpack";
import KnarrWebpackPluginDefault, { KnarrWebpackPlugin } from "../webpack-plugin.js";
import { writeConsumerState } from "./helpers/consumer-state.js";

type ManagedPath = string | RegExp;
type Compiler = Parameters<KnarrWebpackPlugin["apply"]>[0];

type WatchOptions = { ignored?: unknown };

function createFakeCompiler(
  options: Compiler["options"] = {},
  bundler: "webpack" | "rspack" = "webpack",
) {
  const taps = {
    afterEnvironment: [] as (() => void)[],
    watchRun: [] as ((compiler: Compiler) => Promise<void>)[],
    afterCompile: [] as ((compilation: { contextDependencies: Set<string> }) => Promise<void>)[],
    watchClose: [] as (() => void)[],
  };
  const invalidate = vi.fn();
  const watch = vi.fn((_watchOptions: WatchOptions, _handler: never) => undefined);
  const warnings: string[] = [];
  const compiler: Compiler = {
    options,
    watch,
    ...(bundler === "rspack" && { rspack: {} }),
    watching: { invalidate },
    getInfrastructureLogger: () => ({
      warn: (message: string) => {
        warnings.push(message);
      },
    }),
    hooks: {
      afterEnvironment: { tap: (_name: string, fn: () => void) => taps.afterEnvironment.push(fn) },
      watchRun: { tapPromise: (_name: string, fn: (compiler: Compiler) => Promise<void>) => taps.watchRun.push(fn) },
      afterCompile: {
        tapPromise: (_name: string, fn: (compilation: { contextDependencies: Set<string> }) => Promise<void>) =>
          taps.afterCompile.push(fn),
      },
      watchClose: { tap: (_name: string, fn: () => void) => taps.watchClose.push(fn) },
    },
  };
  return {
    compiler,
    invalidate,
    watch,
    warnings,
    environment: () => taps.afterEnvironment.forEach((fn) => fn()),
    watchRun: () => Promise.all(taps.watchRun.map((fn) => fn(compiler))),
    compile: async () => {
      const compilation = { contextDependencies: new Set<string>() };
      await Promise.all(taps.afterCompile.map((fn) => fn(compilation)));
      return compilation.contextDependencies;
    },
    close: () => taps.watchClose.forEach((fn) => fn()),
  };
}

let root: string;
const stateFile = () => join(root, ".knarr", "state.json");

async function linkPackages(...names: string[]): Promise<void> {
  await writeConsumerState(root, names);
}

function isManaged(paths: ManagedPath[] | undefined, path: string): boolean {
  return (paths ?? []).some((p) => (typeof p === "string" ? path.startsWith(p) : p.test(path)));
}

let fakes: ReturnType<typeof createFakeCompiler>[] = [];

function applyPlugin(
  plugin: KnarrWebpackPlugin,
  options?: Parameters<typeof createFakeCompiler>[0],
  bundler?: Parameters<typeof createFakeCompiler>[1],
) {
  const fake = createFakeCompiler(options, bundler);
  fakes.push(fake);
  plugin.apply(fake.compiler);
  return fake;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "KNARR-webpack-plugin-"));
  await mkdir(join(root, ".knarr"), { recursive: true });
  await mkdir(join(root, "node_modules", "@scope", "lib"), { recursive: true });
  await mkdir(join(root, "node_modules", "other-linked"), { recursive: true });
  await linkPackages("@scope/lib", "other-linked");
});

afterEach(async () => {
  for (const fake of fakes) fake.close();
  fakes = [];
  vi.useRealTimers();
  Reflect.deleteProperty(process.versions, "webcontainer");
  await rm(root, { recursive: true, force: true });
});

describe("KnarrWebpackPlugin snapshot", () => {
  it("is also the default export", () => {
    expect(KnarrWebpackPluginDefault).toBe(KnarrWebpackPlugin);
  });

  it("replaces broad node_modules managed paths with one that skips linked packages", () => {
    const keep = /other-cache/;
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), {
      snapshot: { managedPaths: ["/app/node_modules", /node_modules/, keep] },
    });
    fake.environment();

    const managed = fake.compiler.options.snapshot?.managedPaths;
    expect(managed).toContain(keep);
    expect(managed).not.toContain("/app/node_modules");
    expect(isManaged(managed, "/app/node_modules/react/index.js")).toBe(true);
    expect(isManaged(managed, "C:\\app\\node_modules\\react\\index.js")).toBe(true);
    expect(isManaged(managed, "/app/node_modules/@scope/lib/index.js")).toBe(false);
    expect(isManaged(managed, "C:\\app\\node_modules\\@scope\\lib\\index.js")).toBe(false);
    expect(isManaged(managed, "C:\\app\\node_modules\\other-linked\\index.js")).toBe(false);
    expect(isManaged(managed, "/app/node_modules/other-linked-fork/index.js")).toBe(true);
  });

  it("captures the node_modules directory webpack passes to getManagedItem", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();

    const regexps = (fake.compiler.options.snapshot?.managedPaths ?? []).filter(
      (p): p is RegExp => p instanceof RegExp,
    );
    expect(regexps).toHaveLength(1);
    const cases: [string, string][] = [
      ["/app/node_modules/react/index.js", "/app/node_modules/"],
      ["C:\\app\\node_modules\\react\\index.js", "C:\\app\\node_modules\\"],
      ["/app/node_modules/react", "/app/node_modules/"],
      ["/app/node_modules/@babel/core/index.js", "/app/node_modules/"],
      [
        "/app/node_modules/@scope/lib/node_modules/react/index.js",
        "/app/node_modules/@scope/lib/node_modules/",
      ],
    ];
    for (const [path, managedDir] of cases) {
      expect(regexps[0]!.exec(path)?.[1], path).toBe(managedDir);
    }
  });

  it("creates the snapshot config when webpack has none, using compiler.context as the root", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin(), { context: root });
    fake.environment();
    expect(isManaged(fake.compiler.options.snapshot?.managedPaths, "/x/node_modules/react/a.js")).toBe(true);
    expect(isManaged(fake.compiler.options.snapshot?.managedPaths, "/x/node_modules/@scope/lib/a.js")).toBe(false);
  });

  it("excludes a package linked after the compiler started", async () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();

    const managed = fake.compiler.options.snapshot?.managedPaths;
    expect(isManaged(managed, "/app/node_modules/new-pkg/index.js")).toBe(true);

    await mkdir(join(root, "node_modules", "new-pkg"), { recursive: true });
    await linkPackages("@scope/lib", "other-linked", "new-pkg");
    await vi.waitFor(() => expect(fake.invalidate).toHaveBeenCalled(), { timeout: 10_000, interval: 50 });

    expect(isManaged(managed, "/app/node_modules/new-pkg/index.js")).toBe(false);
    expect(isManaged(managed, "C:\\app\\node_modules\\new-pkg\\index.js")).toBe(false);
    expect(isManaged(managed, "/app/node_modules/react/index.js")).toBe(true);
  });

  it("installs the matcher before anything is linked", async () => {
    await rm(stateFile());
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();

    const managed = fake.compiler.options.snapshot?.managedPaths ?? [];
    expect(managed.filter((p) => p instanceof RegExp)).toHaveLength(1);
    expect(isManaged(managed, "/app/node_modules/react/index.js")).toBe(true);
  });

  it("keeps a source rspack can compile for the packages linked at startup", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();

    const matcher = (fake.compiler.options.snapshot?.managedPaths ?? []).find(
      (p): p is RegExp => p instanceof RegExp,
    );
    const nativeCopy = new RegExp(matcher?.source ?? "");
    expect(nativeCopy.test("/app/node_modules/other-linked/index.js")).toBe(false);
    expect(nativeCopy.test("/app/node_modules/react/index.js")).toBe(true);
  });

  it("warns once while state.json stays untrusted, and keeps the last good links", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();
    expect(fake.warnings).toEqual([]);

    await writeFile(stateFile(), "{ broken");
    await vi.advanceTimersByTimeAsync(1000 + 200);
    await writeFile(stateFile(), "{ broken again");
    await vi.advanceTimersByTimeAsync(1000 + 200);

    expect(fake.warnings).toHaveLength(1);
    expect(fake.warnings[0]).toContain(stateFile());
    expect(fake.warnings[0]).toContain("knarr doctor");
    expect([...(await fake.compile())]).toEqual([
      join(root, "node_modules", "@scope/lib"),
      join(root, "node_modules", "other-linked"),
    ]);
  });

  it("warns when state.json comes from a newer knarr, and stays quiet when it is missing", async () => {
    await writeFile(stateFile(), JSON.stringify({ version: "2", links: {} }));
    const fromNewerKnarr = applyPlugin(new KnarrWebpackPlugin({ root }));
    fromNewerKnarr.environment();
    expect(fromNewerKnarr.warnings).toHaveLength(1);
    expect(fromNewerKnarr.warnings[0]).toContain("knarr doctor");

    await rm(stateFile());
    const nothingLinked = applyPlugin(new KnarrWebpackPlugin({ root }));
    nothingLinked.environment();
    expect(nothingLinked.warnings).toEqual([]);
  });

  it("adds linked package directories as context dependencies", async () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    expect([...(await fake.compile())]).toEqual([
      join(root, "node_modules", "@scope/lib"),
      join(root, "node_modules", "other-linked"),
    ]);
  });
});

describe("KnarrWebpackPlugin module.unsafeCache", () => {
  const moduleIn = (file: string | null) => ({ nameForCondition: () => file });

  function unsafeCacheOf(fake: ReturnType<typeof createFakeCompiler>) {
    fake.environment();
    return fake.compiler.options.module?.unsafeCache as (module: ReturnType<typeof moduleIn>) => unknown;
  }

  it("re-resolves linked packages and keeps the configured answer for the rest", () => {
    const inNodeModules = (module: ReturnType<typeof moduleIn>) =>
      module.nameForCondition()?.includes("node_modules") ?? false;
    const unsafeCache = unsafeCacheOf(
      applyPlugin(new KnarrWebpackPlugin({ root }), { module: { unsafeCache: inNodeModules } }),
    );
    expect(unsafeCache(moduleIn("/app/node_modules/@scope/lib/index.js"))).toBe(false);
    expect(unsafeCache(moduleIn("C:\\app\\node_modules\\other-linked\\index.js"))).toBe(false);
    expect(unsafeCache(moduleIn("/app/node_modules/react/index.js"))).toBe(true);
    expect(unsafeCache(moduleIn("/app/src/index.js"))).toBe(false);
    expect(unsafeCache(moduleIn(null))).toBe(false);
  });

  it("treats true as every module but the linked ones", () => {
    const unsafeCache = unsafeCacheOf(applyPlugin(new KnarrWebpackPlugin({ root }), { module: { unsafeCache: true } }));
    expect(unsafeCache(moduleIn("/app/node_modules/@scope/lib/index.js"))).toBe(false);
    expect(unsafeCache(moduleIn("/app/src/index.js"))).toBe(true);
  });

  it.each([[false], [undefined]])("leaves %s off", (value) => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), { module: { unsafeCache: value } });
    expect(unsafeCacheOf(fake)).toBe(value);
  });

  it("leaves rspack's alone", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), { module: { unsafeCache: true } }, "rspack");
    expect(unsafeCacheOf(fake)).toBe(true);
  });
});

describe("KnarrWebpackPlugin rspack persistent cache", () => {
  function cacheVersion(cache: unknown, bundler: "webpack" | "rspack" = "rspack"): unknown {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), { cache }, bundler);
    fake.environment();
    const { cache: after } = fake.compiler.options;
    return typeof after === "object" && after !== null && "version" in after ? after.version : undefined;
  }

  it("does not read a cache written with other packages linked", async () => {
    const before = cacheVersion({ type: "persistent", version: "mine" });
    expect(before).toContain("mine");

    await linkPackages("other-linked", "@scope/lib");
    expect(cacheVersion({ type: "persistent", version: "mine" })).toBe(before);

    await linkPackages("@scope/lib");
    expect(cacheVersion({ type: "persistent", version: "mine" })).not.toBe(before);
  });

  it("keeps the version while nothing is linked, and other cache kinds and webpack as they are", async () => {
    expect(cacheVersion({ type: "memory" })).toBeUndefined();
    expect(cacheVersion(true)).toBeUndefined();
    expect(cacheVersion({ type: "persistent", version: "mine" }, "webpack")).toBe("mine");
    await linkPackages();
    expect(cacheVersion({ type: "persistent", version: "mine" })).toBe("mine");
  });
});

describe("KnarrWebpackPlugin watchOptions.ignored", () => {
  function startWatching(fake: ReturnType<typeof createFakeCompiler>, watchOptions: WatchOptions) {
    fake.compiler.watch?.(watchOptions, undefined as never);
    return fake.watch.mock.calls[0]?.[0];
  }

  it("lets rspack watch linked packages while it still ignores the rest of node_modules and .git", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), {}, "rspack");
    fake.environment();
    const { ignored } = startWatching(fake, {}) ?? {};
    if (typeof ignored !== "function") throw new Error(`expected an ignored function, got ${String(ignored)}`);

    const cases: [string, boolean][] = [
      ["/app/node_modules/react/index.js", true],
      ["C:\\app\\node_modules\\react\\index.js", true],
      ["/app/.git/HEAD", true],
      ["/app/node_modules/@scope/lib/.git/HEAD", true],
      ["/app/node_modules/other-linked-fork/index.js", true],
      ["/app/src/index.js", false],
      ["/app/node_modules", false],
      ["/app/node_modules/@scope/lib", false],
      ["/app/node_modules/@scope/lib/dist/index.js", false],
      ["C:\\app\\node_modules\\other-linked\\index.js", false],
      ["/app/node_modules/.pnpm/@scope+lib@1.0.0/node_modules/@scope/lib/index.js", false],
    ];
    for (const [path, expected] of cases) expect(ignored(path), path).toBe(expected);
  });

  it("ignores all of node_modules on rspack while nothing is linked", async () => {
    await rm(stateFile());
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), {}, "rspack");
    fake.environment();
    const { ignored } = startWatching(fake, {}) ?? {};
    if (typeof ignored !== "function") throw new Error("expected an ignored function");
    expect(ignored("/app/node_modules/")).toBe(true);
    expect(ignored("/app/node_modules/@scope/lib/index.js")).toBe(true);
  });

  it("keeps a watchOptions.ignored the user set", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }), {}, "rspack");
    const userOptions = { ignored: /dist/ };
    expect(startWatching(fake, userOptions)).toBe(userOptions);
  });

  it("leaves webpack's watch alone, since webpack ignores nothing by default", () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    expect(fake.compiler.watch).toBe(fake.watch);
  });
});

describe("KnarrWebpackPlugin watch mode", () => {
  it("invalidates the compiler after a linked package file is added or changed", async () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();
    await fake.watchRun();

    await vi.waitFor(
      async () => {
        await writeFile(join(root, "node_modules", "@scope", "lib", "index.js"), `export const t = ${Date.now()};`);
        expect(fake.invalidate).toHaveBeenCalled();
      },
      { timeout: 10_000, interval: 500 },
    );
  });

  it("does not invalidate for files outside linked packages", async () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();
    await mkdir(join(root, "node_modules", "react"), { recursive: true });
    await writeFile(join(root, "node_modules", "react", "index.js"), "");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(fake.invalidate).not.toHaveBeenCalled();
  });

  it("starts watching a newly linked package after state.json changes", async () => {
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();

    await mkdir(join(root, "node_modules", "new-pkg"), { recursive: true });
    await linkPackages("@scope/lib", "other-linked", "new-pkg");
    await vi.waitFor(() => expect(fake.invalidate).toHaveBeenCalled(), { timeout: 10_000, interval: 50 });
    expect([...(await fake.compile())]).toContain(join(root, "node_modules", "new-pkg"));

    fake.invalidate.mockClear();
    await vi.waitFor(
      async () => {
        await writeFile(join(root, "node_modules", "new-pkg", "index.js"), `export const t = ${Date.now()};`);
        expect(fake.invalidate).toHaveBeenCalled();
      },
      { timeout: 10_000, interval: 500 },
    );
  });

  it("picks up a state.json created after the watcher started", async () => {
    await rm(stateFile());
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();

    await mkdir(join(root, "node_modules", "late-pkg"), { recursive: true });
    await linkPackages("late-pkg");
    await vi.waitFor(
      async () => {
        expect([...(await fake.compile())]).toContain(join(root, "node_modules", "late-pkg"));
        expect(fake.invalidate).toHaveBeenCalled();
      },
      { timeout: 10_000, interval: 50 },
    );

    expect(isManaged(fake.compiler.options.snapshot?.managedPaths, "/app/node_modules/late-pkg/index.js")).toBe(
      false,
    );
  });

  it("picks up the first link even when chokidar reports nothing", async () => {
    vi.doMock("chokidar", () => ({
      watch: () => ({ on: () => undefined, add: () => undefined, close: () => Promise.resolve() }),
    }));
    try {
      await rm(stateFile());
      const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
      fake.environment();
      await fake.watchRun();

      await mkdir(join(root, "node_modules", "late-pkg"), { recursive: true });
      await linkPackages("late-pkg");
      await vi.waitFor(
        async () => {
          expect([...(await fake.compile())]).toContain(join(root, "node_modules", "late-pkg"));
          expect(fake.invalidate).toHaveBeenCalled();
        },
        { timeout: 5_000, interval: 100 },
      );
    } finally {
      vi.doUnmock("chokidar");
    }
  });

  it("stops invalidating after watch close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    await fake.watchRun();

    fake.close();
    await linkPackages("@scope/lib");
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.invalidate).not.toHaveBeenCalled();
  });

  it("polls state.json in WebContainers and invalidates when it changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    await linkPackages("@scope/lib");
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    await fake.watchRun();
    await vi.advanceTimersByTimeAsync(1000 + 200);
    expect(fake.invalidate).not.toHaveBeenCalled();

    await linkPackages("@scope/lib", "other-linked");
    await vi.advanceTimersByTimeAsync(1000 + 200);
    expect(fake.invalidate).toHaveBeenCalled();
    expect([...(await fake.compile())]).toContain(join(root, "node_modules", "other-linked"));
  });

  it("invalidates on the first link when state.json appears in WebContainers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    await rm(join(root, ".knarr", "state.json"));
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    await fake.watchRun();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.invalidate).not.toHaveBeenCalled();

    await linkPackages("@scope/lib");
    await vi.advanceTimersByTimeAsync(1000 + 200);
    expect(fake.invalidate).toHaveBeenCalled();
    expect([...(await fake.compile())]).toContain(join(root, "node_modules", "@scope", "lib"));
  });

  it("does not throw when the compiler is not in watch mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.compiler.watching = undefined;
    await fake.watchRun();
    await linkPackages("@scope/lib", "other-linked", "x");
    await expect(vi.advanceTimersByTimeAsync(1200)).resolves.toBeDefined();
    expect(fake.invalidate).not.toHaveBeenCalled();
  });
});

describe("KnarrWebpackPlugin with real webpack", () => {
  async function writePackage(name: string, marker: string): Promise<void> {
    const dir = join(root, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js" }));
    await writeFile(join(dir, "index.js"), `module.exports = { value: "${marker}" };\n`);
  }

  it("compiles a consumer of a linked package without managed-item warnings", async () => {
    await writePackage("@scope/lib", "LINKED_MARKER");
    await writePackage("plain-dep", "PLAIN_MARKER");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(
      join(root, "src", "index.js"),
      "const lib = require('@scope/lib');\nconst dep = require('plain-dep');\nconsole.log(lib.value, dep.value);\n",
    );

    const { default: webpack } = await import("webpack");
    const config: Configuration = {
      mode: "development",
      devtool: false,
      context: root,
      entry: join(root, "src", "index.js"),
      output: { path: join(root, "dist"), filename: "bundle.js" },
      cache: { type: "filesystem", cacheDirectory: join(root, ".webpack-cache") },
      plugins: [new KnarrWebpackPlugin({ root })],
      infrastructureLogging: { level: "error" },
    };
    const stats = await new Promise<Stats>((resolve, reject) => {
      webpack(config, (err, result) => {
        if (err) reject(err);
        else if (!result) reject(new Error("webpack produced no stats"));
        else resolve(result);
      });
    });

    expect(stats.compilation.errors.map((e) => e.message)).toEqual([]);
    const logged = [...stats.compilation.logging.values()]
      .flat()
      .flatMap((entry) => (entry.args ?? []).map(String));
    expect(logged.filter((line) => line.startsWith("Managed item "))).toEqual([]);
    expect(await readFile(join(root, "dist", "bundle.js"), "utf8")).toContain("LINKED_MARKER");
  }, 60_000);

  it("follows a push that changes a linked package's entry file", async () => {
    await writeConsumerState(root, ["moving-lib"]);
    await writePackage("moving-lib", "FIRST_ENTRY");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "index.js"), "const lib = require('moving-lib');\nconsole.log(lib.value);\n");

    const bundle = () => readFile(join(root, "dist", "bundle.js"), "utf8");
    const { default: webpack } = await import("webpack");
    const watching = webpack({
      mode: "development",
      devtool: false,
      context: root,
      entry: join(root, "src", "index.js"),
      output: { path: join(root, "dist"), filename: "bundle.js" },
      cache: { type: "memory" },
      plugins: [new KnarrWebpackPlugin({ root })],
      infrastructureLogging: { level: "error" },
    }).watch({ aggregateTimeout: 50, poll: 100 }, () => {});
    if (!watching) throw new Error("webpack did not start watching");

    try {
      await vi.waitFor(async () => expect(await bundle()).toContain("FIRST_ENTRY"), {
        timeout: 30_000,
        interval: 250,
      });

      const dir = join(root, "node_modules", "moving-lib");
      await writeFile(join(dir, "next.js"), 'module.exports = { value: "SECOND_ENTRY" };\n');
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "moving-lib", version: "1.0.0", main: "next.js" }),
      );

      await vi.waitFor(async () => expect(await bundle()).toContain("SECOND_ENTRY"), {
        timeout: 30_000,
        interval: 250,
      });
    } finally {
      await new Promise<void>((resolve) => watching.close(() => resolve()));
    }
  }, 90_000);

  it("rebuilds a package linked after the first compile, with its version unchanged", async () => {
    await writeConsumerState(root, []);
    await writePackage("late-lib", "FIRST_MARKER");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "index.js"), "const lib = require('late-lib');\nconsole.log(lib.value);\n");

    const bundle = () => readFile(join(root, "dist", "bundle.js"), "utf8");
    const { default: webpack } = await import("webpack");
    const config: Configuration = {
      mode: "development",
      devtool: false,
      context: root,
      entry: join(root, "src", "index.js"),
      output: { path: join(root, "dist"), filename: "bundle.js" },
      cache: { type: "memory" },
      plugins: [new KnarrWebpackPlugin({ root })],
      infrastructureLogging: { level: "error" },
    };

    const errors: unknown[] = [];
    const watching = webpack(config).watch({ aggregateTimeout: 50, poll: 100 }, (err) => {
      if (err) errors.push(err);
    });
    if (!watching) throw new Error("webpack did not start watching");

    try {
      await vi.waitFor(async () => expect(await bundle()).toContain("FIRST_MARKER"), {
        timeout: 30_000,
        interval: 250,
      });

      await writeConsumerState(root, ["late-lib"]);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await writePackage("late-lib", "SECOND_MARKER");

      await vi.waitFor(async () => expect(await bundle()).toContain("SECOND_MARKER"), {
        timeout: 30_000,
        interval: 250,
      });
      expect(errors).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => watching.close(() => resolve()));
    }
  }, 90_000);
});
