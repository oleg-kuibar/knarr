import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { doPush } from "../core/push-engine.js";
import { publish } from "../core/publisher.js";
import { readConsumerState } from "../core/tracker.js";
import { removeSinglePackage } from "../commands/remove.js";
import restoreCommand from "../commands/restore.js";
import updateCommand from "../commands/update.js";
import useCommand from "../commands/use.js";
import { INJECTED_MARKER, exists } from "../utils/fs.js";
import { createSandbox, destroySandbox, linkLib, readJson, runCli, writeJson, writeLibrary, type Sandbox } from "./helpers/cli.js";

interface Hold {
  wait: () => Promise<void>;
  reached: Promise<void>;
  release: () => void;
}

const holds = vi.hoisted(() => ({ inject: undefined as Hold | undefined, restore: undefined as Hold | undefined }));

vi.mock("../core/injector.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/injector.js")>();
  return {
    ...actual,
    inject: async (...args: Parameters<typeof actual.inject>) => {
      await holds.inject?.wait();
      return actual.inject(...args);
    },
    copyBackupIntoPlace: async (...args: Parameters<typeof actual.copyBackupIntoPlace>) => {
      await holds.restore?.wait();
      return actual.copyBackupIntoPlace(...args);
    },
  };
});

function hold(): Hold {
  let signalReached = (): void => undefined;
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => (signalReached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    reached,
    release,
    wait: async () => {
      signalReached();
      await released;
    },
  };
}

let sb: Sandbox;
const installed = (): string => join(sb.consumer, "node_modules", "test-lib");

beforeEach(async () => {
  sb = await createSandbox();
  await mkdir(installed(), { recursive: true });
  await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.5.0" });
  await linkLib(sb);
  await writeLibrary(sb.lib, { content: "changed" });
});

afterEach(async () => {
  holds.inject = undefined;
  holds.restore = undefined;
  await destroySandbox(sb);
});

async function settleWhileHeld(other: Promise<unknown>, held: Hold): Promise<void> {
  await Promise.race([other.catch(() => undefined), delay(500)]);
  held.release();
}

async function expectOriginalRestored(): Promise<void> {
  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
  expect(await exists(join(installed(), "dist"))).toBe(false);
  expect(await exists(join(installed(), INJECTED_MARKER))).toBe(false);
  const read = await readConsumerState(sb.consumer);
  expect(read.reliable && read.state.links["test-lib"]).toBeFalsy();
}

it("remove waits for an in-flight push, then restores the original", async () => {
  const held = hold();
  holds.inject = held;
  const push = doPush(sb.lib, { emitOutput: false });
  await held.reached;
  holds.inject = undefined;

  const remove = removeSinglePackage(sb.consumer, "test-lib");
  await settleWhileHeld(remove, held);
  const [summary] = await Promise.all([push, remove]);

  expect(summary.consumerResults.map((r) => r.status)).toEqual(["updated"]);
  await expectOriginalRestored();
});

const linkWriters = [
  ["update", async () => runCli(updateCommand, [], { cwd: sb.consumer })],
  ["restore", async () => runCli(restoreCommand, [], { cwd: sb.consumer })],
  ["use", async () => runCli(useCommand, [sb.lib, "--skip-build", "--yes"], { cwd: sb.consumer })],
] as const;

it.each(linkWriters)("remove waits for an in-flight %s, then restores the original", async (_name, run) => {
  await publish(sb.lib);
  const held = hold();
  holds.inject = held;
  const writer = run();
  await held.reached;
  holds.inject = undefined;

  const remove = removeSinglePackage(sb.consumer, "test-lib");
  await settleWhileHeld(remove, held);
  const [written] = await Promise.all([writer, remove]);

  expect(written.exitCode).toBeUndefined();
  await expectOriginalRestored();
});

it.each(linkWriters.slice(0, 2))("%s skips a link a running remove drops", async (_name, run) => {
  await publish(sb.lib);
  const held = hold();
  holds.restore = held;
  const remove = removeSinglePackage(sb.consumer, "test-lib");
  await held.reached;
  holds.restore = undefined;

  const writer = run();
  await settleWhileHeld(writer, held);
  const [written] = await Promise.all([writer, remove]);

  expect(written.exitCode).toBeUndefined();
  await expectOriginalRestored();
});

it("push skips a consumer whose link a running remove drops", async () => {
  const held = hold();
  holds.restore = held;
  const remove = removeSinglePackage(sb.consumer, "test-lib");
  await held.reached;
  holds.restore = undefined;

  const push = doPush(sb.lib, { emitOutput: false });
  await settleWhileHeld(push, held);
  const [summary] = await Promise.all([push, remove]);

  expect(summary.consumerResults).toMatchObject([
    { status: "skipped", reason: "not linked in consumer state", copied: 0 },
  ]);
  await expectOriginalRestored();
});

it("push waiting on a link lock skips when reset deletes .knarr meanwhile", async () => {
  const held = hold();
  holds.restore = held;
  const remove = removeSinglePackage(sb.consumer, "test-lib");
  await held.reached;
  holds.restore = undefined;

  const push = doPush(sb.lib, { emitOutput: false });
  await delay(300);
  held.release();
  await remove;
  await rm(join(sb.consumer, ".knarr"), { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  const summary = await push;

  expect(summary.consumerResults).toMatchObject([{ status: "skipped", copied: 0 }]);
  expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
  expect((await readJson(join(installed(), "package.json"))).version).toBe("0.5.0");
});

it("push neither recreates nor locks a registered consumer that was deleted", async () => {
  await rm(sb.consumer, { recursive: true, force: true });

  const summary = await doPush(sb.lib, { emitOutput: false });

  expect(summary.consumerResults.map((r) => r.status)).toEqual(["skipped"]);
  expect(await exists(sb.consumer)).toBe(false);
});
