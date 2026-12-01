import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consola } from "../utils/console.js";
import { createWorkspace, workspacePackageDir } from "./helpers/workspace.js";
import { makeTempDir, runCli, writeLibrary } from "./helpers/cli.js";

const mocks = vi.hoisted(() => ({
  startWatchMode: vi.fn<() => Promise<void>>(),
  startMultiWatchMode: vi.fn<() => Promise<void>>(),
}));

vi.mock("../core/push-engine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/push-engine.js")>();
  return {
    ...actual,
    startWatchMode: mocks.startWatchMode,
    startMultiWatchMode: mocks.startMultiWatchMode,
  };
});

const devCommand = (await import("../commands/dev.js")).default;
const pushCommand = (await import("../commands/push.js")).default;

const FAILING_PREPACK = { prepack: "node fail.cjs" };

let home: string;
let dirs: string[];

async function failingLibrary(): Promise<string> {
  const lib = await makeTempDir("lib");
  dirs.push(lib);
  await writeLibrary(lib, { extra: { scripts: FAILING_PREPACK } });
  await writeFile(join(lib, "fail.cjs"), "process.exit(3);\n");
  return lib;
}

async function workspaceWithFailingPackage(): Promise<string> {
  const root = await createWorkspace([
    { name: "a", scripts: FAILING_PREPACK },
    { name: "b" },
  ]);
  dirs.push(root);
  await writeFile(join(workspacePackageDir(root, "a"), "fail.cjs"), "process.exit(3);\n");
  return root;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "KNARR-home-"));
  process.env.KNARR_HOME = home;
  dirs = [home];
  mocks.startWatchMode.mockReset().mockResolvedValue(undefined);
  mocks.startMultiWatchMode.mockReset().mockResolvedValue(undefined);
  for (const level of ["info", "warn", "error", "success", "start"] as const) {
    vi.spyOn(consola, level).mockImplementation(() => {});
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.KNARR_HOME;
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("watch mode after a failed initial push", () => {
  it("keeps watching when knarr dev cannot publish", async () => {
    const lib = await failingLibrary();

    const run = await runCli(devCommand, ["--skip-build"], { cwd: lib, flags: [] });

    expect(run.exitCode).toBeUndefined();
    expect(mocks.startWatchMode).toHaveBeenCalledTimes(1);
    expect(consola.warn).toHaveBeenCalledWith(
      expect.stringContaining("Initial push failed: prepack script failed with exit code 3")
    );
  });

  it("keeps watching when knarr dev --all cannot publish a package", async () => {
    const root = await workspaceWithFailingPackage();

    const run = await runCli(devCommand, ["--all", "--skip-build"], { cwd: root, flags: [] });

    expect(run.exitCode).toBeUndefined();
    expect(mocks.startMultiWatchMode).toHaveBeenCalledTimes(1);
  });

  it("keeps watching when knarr push --watch cannot publish", async () => {
    const lib = await failingLibrary();

    const run = await runCli(pushCommand, ["--watch", "--skip-build"], { cwd: lib, flags: [] });

    expect(run.exitCode).toBeUndefined();
    expect(mocks.startWatchMode).toHaveBeenCalledTimes(1);
  });

  it("still fails knarr push --all, which is not watching", async () => {
    const root = await workspaceWithFailingPackage();

    const run = await runCli(pushCommand, ["--all"], { cwd: root, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(consola.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to push 1 workspace package")
    );
    expect(mocks.startWatchMode).not.toHaveBeenCalled();
  });

  it("still fails knarr dev --all on a dependency cycle", async () => {
    const root = await createWorkspace([
      { name: "a", dependencies: { b: "workspace:*" } },
      { name: "b", dependencies: { a: "workspace:*" } },
    ]);
    dirs.push(root);

    const run = await runCli(devCommand, ["--all", "--skip-build"], { cwd: root, flags: [] });

    expect(run.exitCode).toBe(1);
    expect(consola.error).toHaveBeenCalledWith(
      expect.stringContaining("Dependency cycle detected")
    );
    expect(mocks.startMultiWatchMode).not.toHaveBeenCalled();
  });
});
