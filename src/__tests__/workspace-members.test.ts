import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { addPackageToConsumer } from "../commands/add-flow.js";
import removeCommand from "../commands/remove.js";
import { publish } from "../core/publisher.js";
import { doPush } from "../core/push-engine.js";
import { restoreLinks } from "../core/restore-links.js";
import { readConsumerState, registerConsumer, withLinkLock } from "../core/tracker.js";
import { exists } from "../utils/fs.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { getConsumerBackupPath } from "../utils/paths.js";
import { makeTempDir, runCli, runIn, writeLibrary } from "./helpers/cli.js";

const LINKED = 'module.exports = "linked";';
const PUSHED = 'module.exports = "pushed";';

let home: string;
let lib: string;
let root: string;
let web: string;
let mobile: string;
let installed: string;

const layouts = [
  {
    name: "pnpm",
    files: { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "pnpm-workspace.yaml": "packages:\n  - apps/*\n" },
    packageDir: ".pnpm/test-lib@1.0.0/node_modules/test-lib",
  },
  {
    name: "Yarn pnpm-linker",
    files: { "yarn.lock": "", ".yarnrc.yml": "nodeLinker: pnpm\n" },
    packageDir: ".store/test-lib-npm-1.0.0-abc/package",
  },
  {
    name: "Bun isolated",
    files: { "bun.lock": "{}" },
    packageDir: ".bun/test-lib@1.0.0/node_modules/test-lib",
  },
];

async function writeInstalled(content: string): Promise<void> {
  await rm(installed, { recursive: true, force: true });
  await mkdir(join(installed, "dist"), { recursive: true });
  await writeFile(join(installed, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
  await writeFile(join(installed, "dist", "index.js"), content);
}

async function linkDir(target: string, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function writeWorkspace(layout: (typeof layouts)[number]): Promise<void> {
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["apps/*"] }));
  for (const [file, content] of Object.entries(layout.files)) await writeFile(join(root, file), content);
  installed = join(root, "node_modules", layout.packageDir);
  await writeInstalled("registry");
  for (const member of [web, mobile]) {
    await mkdir(member, { recursive: true });
    await writeFile(
      join(member, "package.json"),
      JSON.stringify({ name: "member", version: "1.0.0", dependencies: { "test-lib": "1.0.0" } })
    );
    await linkDir(installed, join(member, "node_modules", "test-lib"));
  }
}

async function add(member: string): Promise<void> {
  const run = await runIn(member, [], () => addPackageToConsumer({ packageArg: "test-lib", emitOutput: false, yes: true }));
  expect(run.exitCode, run.stderr).toBeUndefined();
}

async function remove(member: string): Promise<string> {
  const run = await runCli(removeCommand, ["test-lib"], { cwd: member });
  expect(run.exitCode, run.stderr).toBeUndefined();
  return `${run.stdout}\n${run.stderr}`;
}

async function rewriteState(member: string, edit: (state: any) => unknown): Promise<void> {
  const path = join(member, ".knarr", "state.json");
  await writeFile(path, JSON.stringify(edit(JSON.parse(await readFile(path, "utf-8")))));
}

function contentIn(member: string): Promise<string> {
  return readFile(join(member, "node_modules", "test-lib", "dist", "index.js"), "utf-8");
}

beforeEach(async () => {
  home = await makeTempDir("members-home");
  lib = await makeTempDir("members-lib");
  root = await makeTempDir("members-root");
  web = join(root, "apps", "web");
  mobile = join(root, "apps", "mobile");
  process.env.KNARR_HOME = home;
  await writeLibrary(lib, { content: "linked" });
  await publish(lib);
});

afterEach(async () => {
  delete process.env.KNARR_HOME;
  for (const dir of [home, lib, root]) await rm(dir, { recursive: true, force: true });
});

describe.each(layouts)("members of a $name workspace that share an installed package", (layout) => {
  beforeEach(() => writeWorkspace(layout));

  it("link it, and keep it linked until the last one removes it", async () => {
    await add(web);
    await add(mobile);
    expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);

    expect(await remove(mobile)).toContain("still linked in");
    expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);
    expect(await exists(getConsumerBackupPath(mobile, "test-lib"))).toBe(false);

    await remove(web);
    expect([await contentIn(web), await contentIn(mobile)]).toEqual(["registry", "registry"]);
  });

  it("bring the original back when the member that linked first leaves first", async () => {
    await add(web);
    await add(mobile);

    await remove(web);
    expect(await contentIn(mobile)).toBe(LINKED);
    await remove(mobile);

    expect(await contentIn(web)).toBe("registry");
  });

  it("is not its own other member when its path has a second spelling", async () => {
    const alias = join(home, "alias");
    await linkDir(web, alias);
    await add(web);
    await registerConsumer("test-lib", alias);

    await remove(web);

    expect(await contentIn(web)).toBe("registry");
  });

  it("take turns changing it", async () => {
    const order: string[] = [];
    let second: Promise<unknown> = Promise.resolve();

    await withLinkLock(web, "test-lib", async () => {
      second = withLinkLock(mobile, "test-lib", async () => order.push("mobile"));
      await sleep(300);
      order.push("web");
    });
    await second;

    expect(order).toEqual(["web", "mobile"]);
  });

  it("both take the newly installed package as their original", async () => {
    await add(web);
    await add(mobile);
    await writeInstalled("registry 2");

    for (const member of [web, mobile]) {
      await restoreLinks(member, await inspectProjectPackageManager(member), ["test-lib"]);
    }
    expect(await contentIn(mobile)).toBe(LINKED);
    await remove(web);
    await remove(mobile);

    expect(await contentIn(web)).toBe("registry 2");
  });

  it("both get a push", async () => {
    await add(web);
    await add(mobile);
    await writeLibrary(lib, { content: "pushed" });

    const summary = await doPush(lib, { emitOutput: false });

    expect(summary).toMatchObject({ consumerCount: 2, failedConsumerCount: 0 });
    expect([await contentIn(web), await contentIn(mobile)]).toEqual([PUSHED, PUSHED]);
    expect((await readConsumerState(mobile)).state.links["test-lib"]?.backupExists).toBe(true);
  });

  it("keep the shared copy when remove runs in a member without a link, after an add that was killed", async () => {
    await add(web);
    const statePath = join(web, ".knarr", "state.json");
    const state = JSON.parse(await readFile(statePath, "utf-8"));
    await writeFile(statePath, JSON.stringify({ ...state, links: {} }));
    await rm(join(home, "consumers.json"));

    expect(await remove(mobile)).toContain("Another project may use that copy");
    expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);

    await remove(web);
    expect([await contentIn(web), await contentIn(mobile)]).toEqual(["registry", "registry"]);
  });

  describe("when the add of the first one was killed", () => {
    beforeEach(async () => {
      await add(web);
      await add(mobile);
      await rewriteState(web, (state) => ({ ...state, links: {} }));
      await rm(getConsumerBackupPath(mobile, "test-lib"), { recursive: true });
      await rewriteState(mobile, (state) => {
        state.links["test-lib"].backupExists = false;
        return state;
      });
    });

    it("keep the shared copy when the other one leaves", async () => {
      expect(await remove(mobile)).toContain("left it in place");
      expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);

      await remove(web);
      expect([await contentIn(web), await contentIn(mobile)]).toEqual(["registry", "registry"]);
    });

    it("take over its backup when it links again and leaves", async () => {
      await add(web);

      await remove(web);
      expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);
      await remove(mobile);

      expect([await contentIn(web), await contentIn(mobile)]).toEqual(["registry", "registry"]);
    });

    it("take over its backup when it leaves", async () => {
      expect(await remove(web)).toContain("still linked in");
      expect([await contentIn(web), await contentIn(mobile)]).toEqual([LINKED, LINKED]);

      await remove(mobile);
      expect([await contentIn(web), await contentIn(mobile)]).toEqual(["registry", "registry"]);
    });
  });

  it("refuse a package that another project's store holds", async () => {
    const foreign = await makeTempDir("members-foreign");
    try {
      const target = join(foreign, "node_modules", layout.packageDir);
      await mkdir(join(target, "dist"), { recursive: true });
      await writeFile(join(target, "package.json"), JSON.stringify({ name: "test-lib", version: "1.0.0" }));
      await writeFile(join(target, "dist", "index.js"), "foreign");
      await rm(join(web, "node_modules", "test-lib"), { recursive: true });
      await linkDir(target, join(web, "node_modules", "test-lib"));

      await expect(
        runIn(web, [], () => addPackageToConsumer({ packageArg: "test-lib", emitOutput: false, yes: true }))
      ).resolves.toMatchObject({ exitCode: 1 });

      expect(await readFile(join(target, "dist", "index.js"), "utf-8")).toBe("foreign");
    } finally {
      await rm(foreign, { recursive: true, force: true });
    }
  });
});
