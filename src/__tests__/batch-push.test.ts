import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { doPushAll, PushAllError } from "../core/batch-push.js";
import { getStoreEntry } from "../core/store.js";
import { CycleError } from "../utils/topo-sort.js";
import { consola } from "../utils/console.js";
import { exists } from "../utils/fs.js";
import { createWorkspace } from "./helpers/workspace.js";
import type { WorkspacePackageSpec } from "./helpers/workspace.js";

let home: string;
let root: string | null = null;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "KNARR-home-"));
  process.env.KNARR_HOME = home;
  for (const level of ["info", "warn", "error", "success", "start"] as const) {
    vi.spyOn(consola, level).mockImplementation(() => {});
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.KNARR_HOME;
  await rm(home, { recursive: true, force: true });
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

const recordPublish = { preknarr: "node ../../record.cjs" };

async function workspaceRecordingPublishOrder(specs: WorkspacePackageSpec[]): Promise<string> {
  const created = await createWorkspace(specs.map((s) => ({ scripts: recordPublish, ...s })));
  await writeFile(
    join(created, "record.cjs"),
    "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'order.log'), process.env.npm_package_name + '\\n');\n"
  );
  return created;
}

async function publishOrder(workspaceRoot: string): Promise<string[]> {
  const logPath = join(workspaceRoot, "order.log");
  if (!(await exists(logPath))) return [];
  return (await readFile(logPath, "utf-8")).trim().split("\n");
}

async function inStore(name: string): Promise<boolean> {
  return (await getStoreEntry(name, "1.0.0")) !== null;
}

const chain: WorkspacePackageSpec[] = [
  { name: "a-app", dependencies: { "m-mid": "workspace:*" } },
  { name: "m-mid", dependencies: { "z-core": "workspace:*" } },
  { name: "z-core" },
  { name: "solo" },
];

describe("doPushAll", () => {
  it("publishes every package after the packages it depends on", async () => {
    root = await workspaceRecordingPublishOrder(chain);

    await doPushAll(root, { runScripts: false });

    const order = await publishOrder(root);
    expect([...order].sort()).toEqual(["a-app", "m-mid", "solo", "z-core"]);
    expect(order.indexOf("z-core")).toBeLessThan(order.indexOf("m-mid"));
    expect(order.indexOf("m-mid")).toBeLessThan(order.indexOf("a-app"));
    const app = await getStoreEntry("a-app", "1.0.0");
    const manifest = await readFile(join(app?.packageDir ?? "", "package.json"), "utf-8");
    expect(manifest).toContain('"m-mid": "1.0.0"');
  });

  it("skips every transitive dependent of a package that fails to publish", async () => {
    root = await workspaceRecordingPublishOrder([
      ...chain.filter((s) => s.name !== "z-core"),
      { name: "z-core", scripts: { preknarr: "node -e \"process.exit(3)\"" } },
    ]);

    const failure = doPushAll(root, { runScripts: false });
    await expect(failure).rejects.toThrow("Failed to push 1 workspace package(s)");
    await expect(failure).rejects.toBeInstanceOf(PushAllError);
    await expect(failure).rejects.toMatchObject({
      summary: { packageCount: 4, pushed: 1, failedPackages: ["z-core"] },
    });

    expect(await publishOrder(root)).toEqual(["solo"]);
    expect(await inStore("z-core")).toBe(false);
    expect(await inStore("m-mid")).toBe(false);
    expect(await inStore("a-app")).toBe(false);
    expect(await inStore("solo")).toBe(true);
    expect(vi.mocked(consola.warn).mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringMatching(/^Failed to push z-core: preknarr script failed/)
    );
  });

  it("skips requested packages and their dependents without failing", async () => {
    root = await workspaceRecordingPublishOrder(chain);

    const result = await doPushAll(root, { runScripts: false, skipPackages: ["m-mid"] });

    expect(result).toMatchObject({
      packageCount: 4,
      pushed: 2,
      failedPackages: [],
      skippedPackages: expect.arrayContaining(["m-mid", "a-app"]) as unknown,
    });
    expect(result.skippedPackages).toHaveLength(2);
    expect(result.summaries.map((s) => s.name).sort()).toEqual(["solo", "z-core"]);
    expect((await publishOrder(root)).sort()).toEqual(["solo", "z-core"]);
    expect(await inStore("a-app")).toBe(false);
    expect(vi.mocked(consola.warn).mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringMatching(/^Pushed 2\/4 packages in .* \(2 skipped\)$/)
    );
  });

  it("leaves private packages out of the push", async () => {
    root = await workspaceRecordingPublishOrder([{ name: "pub" }, { name: "internal", private: true }]);

    await doPushAll(root, { runScripts: false });

    expect(await publishOrder(root)).toEqual(["pub"]);
    expect(consola.info).toHaveBeenCalledWith("Skipping 1 private workspace package(s)");
  });

  it("does nothing when no package is publishable", async () => {
    root = await workspaceRecordingPublishOrder([{ name: "internal", private: true }]);

    const result = await doPushAll(root, { runScripts: false });

    expect(result).toMatchObject({ packageCount: 0, pushed: 0, summaries: [] });
    expect(await publishOrder(root)).toEqual([]);
    expect(consola.warn).toHaveBeenCalledWith("No publishable workspace packages found");
  });

  it("rejects a dependency cycle before publishing anything", async () => {
    root = await workspaceRecordingPublishOrder([
      { name: "x", dependencies: { y: "workspace:*" } },
      { name: "y", dependencies: { x: "workspace:*" } },
    ]);

    await expect(doPushAll(root, { runScripts: false })).rejects.toBeInstanceOf(CycleError);
    expect(await publishOrder(root)).toEqual([]);
  });
});
