import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { publish } from "../core/publisher.js";
import { getStoreEntry } from "../core/store.js";
import { createSandbox, destroySandbox, linkLib, readJson, runCli, writeJson, type Sandbox } from "./helpers/cli.js";
import restoreCommand from "../commands/restore.js";
import removeCommand from "../commands/remove.js";

const stagingMove = vi.hoisted(() => ({ armed: false, failed: false }));

vi.mock("../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/fs.js")>();
  return {
    ...actual,
    moveDir: async (src: string, dest: string) => {
      if (stagingMove.armed && !stagingMove.failed && basename(src).startsWith(".staging-")) {
        stagingMove.failed = true;
        throw new Error("simulated rename failure");
      }
      return actual.moveDir(src, dest);
    },
  };
});

let sb: Sandbox;

const installed = (): string => join(sb.consumer, "node_modules", "test-lib");
const backupDir = (): string => join(sb.consumer, ".knarr", "backups", "test-lib");

beforeEach(async () => {
  sb = await createSandbox();
  stagingMove.armed = false;
  stagingMove.failed = false;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroySandbox(sb);
});

it("keeps the real install and leaves no stray dirs after a failed backup replacement", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await linkLib(sb);
  await rm(installed(), { recursive: true, force: true });
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.6.0" });
  stagingMove.armed = true;

  const restore = await runCli(restoreCommand, [], { cwd: sb.consumer });
  expect(stagingMove.failed).toBe(true);
  expect(restore.json).toMatchObject({ restored: 0, failed: 1 });
  expect(restore.stderr).toContain(".previous-test-lib");

  await runCli(removeCommand, ["test-lib"], { cwd: sb.consumer });

  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.6.0");
  expect(await readdir(join(sb.consumer, ".knarr", "backups"))).toEqual([]);
});

it("still refreshes the backup when the move succeeds", async () => {
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await linkLib(sb);
  await publish(sb.lib);
  expect(await getStoreEntry("test-lib", "1.0.0")).not.toBeNull();
  await rm(installed(), { recursive: true, force: true });
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.6.0" });

  await runCli(restoreCommand, [], { cwd: sb.consumer });

  expect((await readJson(join(backupDir(), "package.json"))).version).toBe("0.6.0");
  expect(await readdir(join(sb.consumer, ".knarr", "backups"))).toEqual(["test-lib"]);
});
