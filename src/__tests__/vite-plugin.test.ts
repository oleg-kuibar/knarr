import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { createServer, isRunnableDevEnvironment } from "vite";
import type { UserConfig } from "vite";
import picomatch from "picomatch";
import knarrPlugin from "../vite-plugin.js";
import { writeConsumerState } from "./helpers/consumer-state.js";

type Ignored = string | RegExp | ((path: string) => boolean);

const VITE_DEFAULT_IGNORED = [
  "**/.git/**",
  "**/node_modules/**",
  "**/test-results/**",
  "/app/node_modules/.vite/**",
];
const USER_IGNORED = "**/fixtures/**";

let root: string;

async function writePackage(dir: string, manifest: object, files: string[] = []): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
  for (const file of files) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "");
  }
}

interface PluginHarness {
  warnings: string[];
  config: (config?: UserConfig) => UserConfig | undefined;
  resolve: (viteRoot?: string) => void;
  serve: (server: unknown) => void;
  close: (environment?: object) => void;
}

function createPlugin(options = {}): PluginHarness {
  const plugin = knarrPlugin(options);
  const warnings: string[] = [];
  return {
    warnings,
    config: (config: UserConfig = {}) =>
      (plugin.config as (config: UserConfig, env: { command: string; mode: string }) => UserConfig | undefined)(
        { root, ...config },
        { command: "serve", mode: "development" },
      ),
    resolve: (viteRoot = root) =>
      (plugin.configResolved as (config: { root: string; logger: { warn: (msg: string) => void } }) => void)({
        root: viteRoot,
        logger: {
          warn: (msg: string) => {
            warnings.push(msg);
          },
        },
      }),
    serve: (server: unknown) => (plugin.configureServer as (server: unknown) => void)(server),
    close: (environment?: object) =>
      (plugin.closeBundle as (this: { environment?: object }) => void).call({ environment }),
  };
}

function runConfigHook(config: UserConfig = {}): UserConfig | undefined {
  return createPlugin().config(config);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "KNARR-vite-plugin-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "consumer" }));
  await writeConsumerState(root, ["@scope/lib", "other-linked"]);
  const nm = join(root, "node_modules");
  await writePackage(join(nm, "@scope/lib"), {
    name: "@scope/lib",
    version: "1.0.0",
    dependencies: {
      "cjs-dep": "1",
      "nested-dep": "1",
      "exports-dep": "1",
      "css-only": "1",
      "css-exports": "1",
      "types-only": "1",
      "missing-dep": "1",
      "other-linked": "1",
      "../escape": "1",
    },
  });
  await writePackage(join(nm, "@scope/lib/node_modules/nested-dep"), { name: "nested-dep", main: "lib/index" }, ["lib/index.js"]);
  await writePackage(join(nm, "cjs-dep"), { name: "cjs-dep" }, ["index.js"]);
  await writePackage(join(nm, "exports-dep"), { name: "exports-dep", exports: { ".": { import: "./esm.mjs" }, "./package.json": "./package.json" } }, ["esm.mjs"]);
  await writePackage(join(nm, "css-only"), { name: "css-only", main: "index.css" }, ["index.css"]);
  await writePackage(join(nm, "css-exports"), { name: "css-exports", exports: { "./styles.css": "./styles.css" } }, ["styles.css"]);
  await writePackage(join(nm, "types-only"), { name: "types-only", types: "index.d.ts" }, ["index.d.ts"]);
  await writePackage(join(nm, "other-linked"), { name: "other-linked" }, ["index.js"]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("knarr vite plugin optimizeDeps", () => {
  it("pre-bundles JavaScript dependencies of linked packages and skips CSS-only, types-only, missing and linked ones", () => {
    const result = runConfigHook();
    expect(result?.optimizeDeps?.exclude).toEqual(["@scope/lib", "other-linked"]);
    expect([...(result?.optimizeDeps?.include ?? [])].sort()).toEqual([
      "@scope/lib > cjs-dep",
      "@scope/lib > exports-dep",
      "@scope/lib > nested-dep",
    ]);
  });

  it("leaves CommonJS packages and packages the user includes to the pre-bundler", async () => {
    const nm = join(root, "node_modules");
    await linkPackages("cjs-lib", "esm-lib", "included", "esm-in-cjs", "user-excluded");
    const write = async (name: string, manifest: object, source: string) => {
      await writePackage(join(nm, name), { name, ...manifest });
      await writeFile(join(nm, name, "index.js"), source);
    };
    await write("cjs-lib", { main: "index.js" }, "exports.v = 1;");
    await write("esm-lib", { dependencies: { "cjs-lib": "1" } }, "export const v = require.main;");
    await write("included", { type: "module", main: "index.js" }, "export const v = 1;");
    await write("esm-in-cjs", { type: "module", main: "index.js" }, "export const v = 'module.exports';");
    await write("user-excluded", { main: "index.js" }, "module.exports = 1;");

    const result = runConfigHook({ optimizeDeps: { include: ["included/sub.js"], exclude: ["user-excluded"] } });

    expect(result?.optimizeDeps?.exclude).toEqual(["user-excluded", "esm-lib", "esm-in-cjs"]);
    expect(result?.optimizeDeps?.include).toEqual(["esm-lib > cjs-lib"]);
  });

  it("rebuilds the pre-bundle of a linked package in a custom cacheDir, which knarr push does not clear", async () => {
    await linkPackages("cjs-lib");
    const lib = join(root, "node_modules", "cjs-lib");
    await writePackage(lib, { name: "cjs-lib" });
    await writeFile(join(lib, "index.js"), "module.exports = 1;");

    expect(runConfigHook({ cacheDir: ".vc" })?.optimizeDeps?.force).toBe(true);
    expect(runConfigHook()?.optimizeDeps?.force).toBeUndefined();
  });

  it("does not repeat entries the user already includes", () => {
    const result = runConfigHook({ optimizeDeps: { include: ["@scope/lib > cjs-dep"] } });
    expect(result?.optimizeDeps?.include).not.toContain("@scope/lib > cjs-dep");
  });
});

interface FakeModule {
  url: string;
  file: string;
  importers: Set<FakeModule>;
}

function fakeModule(url: string, file: string, importers: FakeModule[] = []): FakeModule {
  return { url, file, importers: new Set(importers) };
}

function createFakeServer(restart: () => Promise<void> = () => Promise.resolve()) {
  const added: string[] = [];
  const errors: string[] = [];
  const reloads: unknown[] = [];
  const invalidated: FakeModule[] = [];
  const modules: FakeModule[] = [];
  const options: { ignored?: Ignored[] } = { ignored: [...VITE_DEFAULT_IGNORED, USER_IGNORED] };
  const watcher = Object.assign(new EventEmitter(), {
    options,
    add: (path: string) => {
      added.push(path);
    },
  });
  const httpServer = new EventEmitter();
  const environments = { client: { name: "client" }, ssr: { name: "ssr" } };
  const server = {
    watcher,
    httpServer,
    environments,
    config: {
      optimizeDeps: { exclude: ["@scope/lib", "other-linked"] },
      logger: { error: (msg: string) => errors.push(msg) },
    },
    hot: { send: (payload: unknown) => reloads.push(payload) },
    restart: vi.fn(restart),
    moduleGraph: {
      get fileToModulesMap() {
        return new Map(modules.map((m) => [m.file, new Set([m])]));
      },
      invalidateModule: (m: FakeModule, _seen: unknown, timestamp: unknown, isHmr: unknown) => {
        expect(timestamp).toEqual(expect.any(Number));
        expect(isHmr).toBe(true);
        invalidated.push(m);
      },
    },
  };
  return { server, watcher, httpServer, environments, added, errors, reloads, invalidated, modules };
}

type FakeServer = ReturnType<typeof createFakeServer>;

function startDevServer(fake: FakeServer, options = {}): PluginHarness {
  const harness = createPlugin(options);
  harness.resolve();
  harness.serve(fake.server);
  return harness;
}

const stateFile = () => normalize(join(root, ".knarr", "state.json"));
const linkedFile = (pkg: string, file = "index.js") => normalize(join(root, "node_modules", pkg, file));

async function linkPackages(...names: string[]): Promise<void> {
  await writeConsumerState(root, names);
}

function isIgnored(fake: FakeServer, path: string): boolean {
  return (fake.watcher.options.ignored ?? []).some((entry) =>
    typeof entry === "string" ? picomatch(entry, { dot: true })(path) : typeof entry === "function" ? entry(path) : entry.test(path),
  );
}

describe("knarr vite plugin config hook", () => {
  it("does nothing for builds", () => {
    const plugin = knarrPlugin();
    const hook = plugin.config as (config: UserConfig, env: { command: string; mode: string }) => UserConfig | undefined;
    expect(hook({ root }, { command: "build", mode: "production" })).toBeUndefined();
    expect(plugin.apply).toBe("serve");
  });

  it("leaves optimizeDeps alone when nothing is linked or state.json is corrupt", async () => {
    await writeFile(stateFile(), "{ not json");
    expect(runConfigHook()?.optimizeDeps).toBeUndefined();
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toContain("knarr doctor");

    vi.mocked(console.warn).mockClear();
    await writeConsumerState(root, []);
    expect(runConfigHook()?.optimizeDeps).toBeUndefined();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("keeps user excludes and appends linked packages once", () => {
    const result = runConfigHook({ optimizeDeps: { exclude: ["user-pkg", "other-linked"] } });
    expect(result?.optimizeDeps?.exclude).toEqual(["user-pkg", "other-linked", "@scope/lib"]);
  });

  it("skips linked packages that are not installed", async () => {
    await linkPackages("not-installed");
    expect(runConfigHook()?.optimizeDeps).toEqual({ exclude: ["not-installed"], include: [] });
  });

  it("finds entries through module, string exports and extensionless directories, and skips array exports", async () => {
    const nm = join(root, "node_modules");
    await linkPackages("host");
    await writePackage(join(nm, "host"), {
      name: "host",
      dependencies: { "module-dep": "1", "string-exports": "1", "dir-entry": "1", "array-exports": "1", "nested-condition": "1", "no-entry": "1" },
    });
    await writePackage(join(nm, "module-dep"), { name: "module-dep", module: "esm.js" }, ["esm.js"]);
    await writePackage(join(nm, "string-exports"), { name: "string-exports", exports: "./main.cjs" }, ["main.cjs"]);
    await writePackage(join(nm, "dir-entry"), { name: "dir-entry", main: "lib" }, ["lib/index.js"]);
    await writePackage(join(nm, "array-exports"), { name: "array-exports", exports: ["./a.js"] }, ["a.js"]);
    await writePackage(join(nm, "nested-condition"), { name: "nested-condition", exports: { ".": { import: { default: "./d.mjs" } } } }, ["d.mjs"]);
    await writePackage(join(nm, "no-entry"), { name: "no-entry" });
    const include = [...(runConfigHook()?.optimizeDeps?.include ?? [])].sort();
    expect(include).toEqual(["host > dir-entry", "host > module-dep", "host > nested-condition", "host > string-exports"]);
  });

  it("inlines only ESM linked packages into SSR, because Vite's module runner cannot evaluate CommonJS", async () => {
    expect(runConfigHook()?.ssr).toBeUndefined();

    const nm = join(root, "node_modules");
    await linkPackages("esm-type", "esm-mjs", "cjs-entry-in-esm", "cjs-only", "not-installed");
    await writePackage(join(nm, "esm-type"), { name: "esm-type", type: "module", main: "index.js" });
    await writePackage(join(nm, "esm-mjs"), { name: "esm-mjs", exports: { ".": { import: "./i.mjs", require: "./i.cjs" } } });
    await writePackage(join(nm, "cjs-entry-in-esm"), { name: "cjs-entry-in-esm", type: "module", exports: "./i.cjs" });
    await writePackage(join(nm, "cjs-only"), { name: "cjs-only", main: "index.js" });
    expect(runConfigHook({ ssr: { noExternal: ["user-pkg"] } })?.ssr).toEqual({ noExternal: ["esm-type", "esm-mjs"] });
  });

  it("logs the excluded packages once when Vite resolves config for several environments", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const harness = createPlugin();
    harness.config();
    harness.config();
    const excludeLogs = () => log.mock.calls.filter(([msg]) => String(msg).includes("Excluding from pre-bundling"));
    expect(excludeLogs()).toHaveLength(1);

    await writeConsumerState(root, ["@scope/lib"]);
    harness.config();
    expect(excludeLogs()).toHaveLength(2);
  });

  it("keeps a disabled watcher disabled", () => {
    expect(runConfigHook({ server: { watch: null } })?.server).toBeUndefined();
  });

  it("enables polling in WebContainers unless the user already polls", () => {
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    try {
      expect(runConfigHook()?.server?.watch).toMatchObject({ usePolling: true, interval: 1000 });
      expect(runConfigHook({ server: { watch: { usePolling: true } } })?.server?.watch).not.toHaveProperty("usePolling");
    } finally {
      Reflect.deleteProperty(process.versions, "webcontainer");
    }
  });
});

describe("knarr vite plugin consumer root", () => {
  it("finds state.json and node_modules above a nested Vite root", async () => {
    const appRoot = join(root, "app");
    await mkdir(appRoot);
    const harness = createPlugin();
    expect(harness.config({ root: appRoot })?.optimizeDeps?.exclude).toEqual(["@scope/lib", "other-linked"]);

    harness.resolve(appRoot);
    const fake = createFakeServer();
    harness.serve(fake.server);
    expect(fake.added).toEqual([stateFile(), join(root, "node_modules", "@scope/lib"), join(root, "node_modules", "other-linked")]);
  });

  it("stops at the nearest package.json instead of reading a parent project's state", async () => {
    const nested = join(root, "packages", "web");
    await writePackage(nested, { name: "web" });
    expect(createPlugin().config({ root: nested })?.optimizeDeps).toBeUndefined();
  });
});

describe("knarr vite plugin untrusted state.json", () => {
  it("keeps watching the packages from the last good read, and warns once", async () => {
    const harness = createPlugin();
    expect(harness.config()?.optimizeDeps?.exclude).toEqual(["@scope/lib", "other-linked"]);

    await writeFile(stateFile(), "{ broken");
    harness.resolve();
    const fake = createFakeServer();
    harness.serve(fake.server);

    expect(fake.added).toEqual([
      stateFile(),
      join(root, "node_modules", "@scope/lib"),
      join(root, "node_modules", "other-linked"),
    ]);
    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain(stateFile());
    expect(harness.warnings[0]).toContain("knarr doctor");
  });

  it("warns about state written by a newer knarr, and stays quiet when the file is missing", async () => {
    await writeFile(stateFile(), JSON.stringify({ version: "2", links: {} }));
    const newerKnarr = createPlugin();
    newerKnarr.resolve();
    newerKnarr.serve(createFakeServer().server);
    expect(newerKnarr.warnings).toHaveLength(1);
    expect(newerKnarr.warnings[0]).toContain("knarr doctor");

    await rm(stateFile());
    const missing = createPlugin();
    missing.resolve();
    missing.serve(createFakeServer().server);
    expect(missing.warnings).toEqual([]);
  });

  it("warns when state.json exists but cannot be read", async () => {
    await rm(stateFile());
    await mkdir(stateFile(), { recursive: true });
    const harness = createPlugin();
    harness.resolve();
    harness.serve(createFakeServer().server);

    expect(harness.warnings).toHaveLength(1);
    expect(harness.warnings[0]).toContain("Cannot read");
    expect(harness.warnings[0]).toContain("knarr doctor");
  });
});

describe("knarr vite plugin dev server", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(process.versions, "webcontainer");
  });

  it("watches state.json and linked packages, letting only linked node_modules through", () => {
    const fake = createFakeServer();
    startDevServer(fake);
    expect(fake.added).toEqual([stateFile(), join(root, "node_modules", "@scope/lib"), join(root, "node_modules", "other-linked")]);
    expect(isIgnored(fake, "/app/node_modules/react/index.js")).toBe(true);
    expect(isIgnored(fake, "/app/node_modules/@scope/lib/index.js")).toBe(false);
    expect(isIgnored(fake, "/app/node_modules/other-linked")).toBe(false);
    expect(isIgnored(fake, "/app/node_modules/other-linked-fork/index.js")).toBe(true);
    expect(isIgnored(fake, "/app/.git/HEAD")).toBe(true);
    expect(isIgnored(fake, "/app/test-results/out.json")).toBe(true);
  });

  it("keeps the ignore entries vite and the user already configured", () => {
    const fake = createFakeServer();
    startDevServer(fake);

    expect(fake.watcher.options.ignored).toContain(USER_IGNORED);
    expect(fake.watcher.options.ignored).toContain("**/.git/**");
    expect(fake.watcher.options.ignored).not.toContain("**/node_modules/**");
    expect(isIgnored(fake, "/app/src/fixtures/big.json")).toBe(true);
    expect(isIgnored(fake, "/app/node_modules/.vite/deps/react.js")).toBe(true);
  });

  it("invalidates a changed linked file and sends one debounced full reload", async () => {
    const fake = createFakeServer();
    const mod = fakeModule("/node_modules/@scope/lib/index.js", linkedFile("@scope/lib"));
    fake.modules.push(mod);
    startDevServer(fake);

    fake.watcher.emit("change", linkedFile("@scope/lib"));
    fake.watcher.emit("change", linkedFile("@scope/lib", "other.js"));
    fake.watcher.emit("add", linkedFile("other-linked", "new.js"));
    expect(fake.reloads).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);

    expect(fake.invalidated).toEqual([mod]);
    expect(fake.reloads).toEqual([{ type: "full-reload", path: "*" }]);
    expect(fake.server.restart).not.toHaveBeenCalled();
  });

  it("ignores changes outside linked packages", async () => {
    const fake = createFakeServer();
    startDevServer(fake);
    fake.watcher.emit("change", normalize(join(root, "src", "main.ts")));
    fake.watcher.emit("add", normalize(join(root, "node_modules", "react", "index.js")));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.reloads).toEqual([]);
  });

  it("reloads linked modules when state.json changes without new packages", async () => {
    const fake = createFakeServer();
    const importer = fakeModule("/src/main.ts", normalize(join(root, "src", "main.ts")));
    const linked = fakeModule("/node_modules/other-linked/index.js", linkedFile("other-linked"), [importer]);
    const unrelated = fakeModule("/src/other.ts", normalize(join(root, "src", "other.ts")));
    fake.modules.push(linked, importer, unrelated);
    startDevServer(fake);

    await writeConsumerState(root, ["@scope/lib", "other-linked"], "feedfeed");
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(200);

    expect(fake.invalidated).toEqual([linked, importer]);
    expect(fake.reloads).toHaveLength(1);
    expect(fake.server.restart).not.toHaveBeenCalled();
  });

  it("restarts with a fresh pre-bundle when a package that Vite pre-bundles is pushed", async () => {
    const fake = createFakeServer();
    fake.server.config.optimizeDeps.exclude = ["@scope/lib"];
    startDevServer(fake);

    await writeConsumerState(root, ["@scope/lib", "other-linked"], "feedfeed");
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    expect(fake.server.restart).toHaveBeenCalledWith(true);
  });

  it("restarts instead of reloading when a served package becomes CommonJS", async () => {
    await writePackage(join(root, "node_modules", "other-linked"), { name: "other-linked", main: "index.js" });
    const fake = createFakeServer();
    const harness = createPlugin();
    harness.config();
    harness.resolve();
    harness.serve(fake.server);

    await writeFile(linkedFile("other-linked"), "exports.value = 2;");
    await writeConsumerState(root, ["@scope/lib", "other-linked"], "feedfeed");
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(200 + 1500);

    expect(fake.reloads).toEqual([]);
    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    harness.close();
  });

  it("notices a first link the watcher never reported", async () => {
    await rm(join(root, ".knarr"), { recursive: true });
    const fake = createFakeServer();
    const harness = startDevServer(fake);

    await linkPackages("@scope/lib");
    await vi.advanceTimersByTimeAsync(1000 + 1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    harness.close();
  });

  it("notices a package linked between the config hook and the server start", async () => {
    const fake = createFakeServer();
    const harness = createPlugin();
    harness.config();
    harness.resolve();
    await linkPackages("@scope/lib", "other-linked", "new-pkg");
    harness.serve(fake.server);

    await vi.advanceTimersByTimeAsync(1000 + 1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    harness.close();
  });

  it("reports a watcher error instead of letting it end the dev server", () => {
    const fake = createFakeServer();
    startDevServer(fake);

    fake.watcher.emit("error", new Error("EBUSY: resource busy or locked"));

    expect(fake.errors.join(" ")).toContain("EBUSY");
  });

  it("restarts once when state.json gains a package and starts watching it", async () => {
    const fake = createFakeServer();
    startDevServer(fake);
    await linkPackages("@scope/lib", "other-linked", "new-pkg");

    fake.watcher.emit("change", stateFile());
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    expect(fake.added).toContain(join(root, "node_modules", "new-pkg"));
    expect(isIgnored(fake, "/app/node_modules/new-pkg/index.js")).toBe(false);
  });

  it("restarts when state.json is created after the server started", async () => {
    await rm(stateFile());
    const fake = createFakeServer();
    startDevServer(fake);
    await linkPackages("new-pkg");

    fake.watcher.emit("add", stateFile());
    await vi.advanceTimersByTimeAsync(1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    expect(fake.added).toContain(join(root, "node_modules", "new-pkg"));
  });

  it("keeps the timers of a server configured before the restarted one closes", async () => {
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    const restarted = createFakeServer();
    const replacement = createFakeServer();
    const harness = createPlugin();
    harness.resolve();
    harness.serve(restarted.server);
    harness.serve(replacement.server);

    harness.close(restarted.environments.ssr);
    harness.close(restarted.environments.client);

    await linkPackages("@scope/lib", "other-linked", "new-pkg");
    await vi.advanceTimersByTimeAsync(1000 + 1500);

    expect(replacement.server.restart).toHaveBeenCalledTimes(1);
    expect(restarted.server.restart).not.toHaveBeenCalled();
    harness.close(replacement.environments.client);
  });

  it("reports a failed restart instead of crashing the dev server", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => {
      errors.push(msg);
    });
    const fake = createFakeServer(() => Promise.reject(new Error("port in use")));
    startDevServer(fake);
    await linkPackages("new-pkg");

    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(1500);

    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    expect(errors.join("\n")).toContain("port in use");
  });

  it("queues a restart requested while one is running and runs it afterwards", async () => {
    let finishFirst = () => {};
    const restarts: Promise<void>[] = [
      new Promise<void>((resolve) => {
        finishFirst = resolve;
      }),
    ];
    const fake = createFakeServer(() => restarts.shift() ?? Promise.resolve());
    startDevServer(fake);

    await linkPackages("first-new");
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(1500);
    expect(fake.server.restart).toHaveBeenCalledTimes(1);

    await linkPackages("first-new", "second-new");
    fake.watcher.emit("change", stateFile());
    await vi.advanceTimersByTimeAsync(1500);
    expect(fake.server.restart).toHaveBeenCalledTimes(1);

    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.server.restart).toHaveBeenCalledTimes(2);
    expect(fake.added).toContain(join(root, "node_modules", "second-new"));
  });

  it("cancels pending reloads and restarts when the server closes in middleware mode", async () => {
    const fake = createFakeServer();
    Reflect.deleteProperty(fake.server, "httpServer");
    const harness = startDevServer(fake);
    fake.watcher.emit("change", linkedFile("@scope/lib"));
    await linkPackages("new-pkg");
    fake.watcher.emit("change", stateFile());

    harness.close();
    await vi.advanceTimersByTimeAsync(5000);

    expect(fake.reloads).toEqual([]);
    expect(fake.server.restart).not.toHaveBeenCalled();
  });

  it("polls state.json in WebContainers and reacts like a watcher event", async () => {
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    const fake = createFakeServer();
    const linked = fakeModule("/node_modules/@scope/lib/index.js", linkedFile("@scope/lib"));
    fake.modules.push(linked);
    const harness = startDevServer(fake);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.reloads).toEqual([]);

    await writeConsumerState(root, ["@scope/lib", "other-linked"], "feedfeed");
    await vi.advanceTimersByTimeAsync(1200);
    expect(fake.invalidated).toEqual([linked]);
    expect(fake.reloads).toHaveLength(1);

    await linkPackages("@scope/lib", "other-linked", "new-pkg");
    await vi.advanceTimersByTimeAsync(1000 + 1500);
    expect(fake.server.restart).toHaveBeenCalledTimes(1);

    harness.close();
    await linkPackages("@scope/lib");
    await vi.advanceTimersByTimeAsync(5000);
    expect(fake.reloads).toHaveLength(1);
  });

  it("restarts on the first link when state.json appears in WebContainers", async () => {
    Object.defineProperty(process.versions, "webcontainer", { value: "1", configurable: true });
    await rm(stateFile());
    const fake = createFakeServer();
    const harness = startDevServer(fake);
    await vi.advanceTimersByTimeAsync(1000);

    await linkPackages("@scope/lib");
    await vi.advanceTimersByTimeAsync(1000 + 1500);
    expect(fake.server.restart).toHaveBeenCalledTimes(1);
    harness.close();
  });

  it("logs watcher setup only when verbose", () => {
    const log = vi.mocked(console.log);
    startDevServer(createFakeServer());
    expect(log.mock.calls.flat().join("\n")).not.toContain("Watching state file");
    startDevServer(createFakeServer(), { verbose: true });
    expect(log.mock.calls.flat().join("\n")).toContain("Watching state file");
  });
});

describe("knarr vite plugin with a real SSR dev server", () => {
  it("renders pushed library code on the next SSR load", async () => {
    const lib = join(root, "node_modules", "demo-lib");
    await writePackage(lib, { name: "demo-lib", version: "1.0.0", type: "module", main: "index.js" });
    await writeFile(join(lib, "index.js"), `export const marker = "V1";\n`);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "entry.js"), `export { marker } from "demo-lib";\n`);
    await linkPackages("demo-lib");

    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, ws: false },
      plugins: [knarrPlugin()],
    });
    try {
      const ssr = server.environments.ssr;
      if (!isRunnableDevEnvironment(ssr)) throw new Error("expected a runnable SSR environment");
      const load = async () => (await ssr.runner.import<{ marker: string }>("/src/entry.js")).marker;
      expect(await load()).toBe("V1");

      await writeFile(join(lib, "index.js"), `export const marker = "V2";\n`);
      await writeConsumerState(root, ["demo-lib"], "feedfeed");

      await vi.waitFor(async () => expect(await load()).toBe("V2"), { timeout: 5000, interval: 50 });
    } finally {
      await server.close();
    }
  }, 15_000);
});
