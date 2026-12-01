import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Configuration, Stats } from "webpack";
import KnarrWebpackPluginDefault, { KnarrWebpackPlugin } from "../webpack-plugin.js";

type ManagedPath = string | RegExp;
type Compiler = Parameters<KnarrWebpackPlugin["apply"]>[0];

function createFakeCompiler(options: { context?: string; snapshot?: { managedPaths?: ManagedPath[] } } = {}) {
  const taps = {
    afterEnvironment: [] as (() => void)[],
    watchRun: [] as ((compiler: Compiler) => Promise<void>)[],
    afterCompile: [] as ((compilation: { contextDependencies: Set<string> }) => Promise<void>)[],
    watchClose: [] as (() => void)[],
  };
  const invalidate = vi.fn();
  const compiler: Compiler = {
    options,
    watching: { invalidate },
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
  await writeFile(stateFile(), JSON.stringify({ links: Object.fromEntries(names.map((n) => [n, {}])) }));
}

function isManaged(paths: ManagedPath[] | undefined, path: string): boolean {
  return (paths ?? []).some((p) => (typeof p === "string" ? path.startsWith(p) : p.test(path)));
}

let fakes: ReturnType<typeof createFakeCompiler>[] = [];

function applyPlugin(plugin: KnarrWebpackPlugin, options?: Parameters<typeof createFakeCompiler>[0]) {
  const fake = createFakeCompiler(options);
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

  it("leaves the snapshot alone when nothing is linked", async () => {
    await writeFile(stateFile(), "{ broken");
    const fake = applyPlugin(new KnarrWebpackPlugin({ root }));
    fake.environment();
    expect(fake.compiler.options.snapshot).toBeUndefined();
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

    await linkPackages("@scope/lib", "other-linked");
    await vi.advanceTimersByTimeAsync(1000 + 200);
    expect(fake.invalidate).toHaveBeenCalled();
    expect([...(await fake.compile())]).toContain(join(root, "node_modules", "other-linked"));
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
});
