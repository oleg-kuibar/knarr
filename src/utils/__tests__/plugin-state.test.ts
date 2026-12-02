import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLinkedPackagesReader } from "../plugin-state.js";
import { consumerStatePath, writeConsumerState } from "../../__tests__/helpers/consumer-state.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "KNARR-plugin-state-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("names the links it cannot use once, and keeps the rest", async () => {
  const warnings: string[] = [];
  const read = createLinkedPackagesReader((message) => warnings.push(message));
  const stateFile = consumerStatePath(root);

  await writeConsumerState(root, ["@scope/lib", "My-Lib"]);
  expect([...read(stateFile).keys()]).toEqual(["@scope/lib"]);
  expect([...read(stateFile).keys()]).toEqual(["@scope/lib"]);

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('"My-Lib"');
  expect(warnings[0]).toContain(stateFile);
  expect(warnings[0]).toContain("knarr doctor");

  await writeConsumerState(root, ["@scope/lib"]);
  expect([...read(stateFile).keys()]).toEqual(["@scope/lib"]);
  expect(warnings).toHaveLength(1);
});

it("names a link whose version is not a version", async () => {
  const warnings: string[] = [];
  const read = createLinkedPackagesReader((message) => warnings.push(message));
  const stateFile = consumerStatePath(root);

  await mkdir(join(root, ".knarr"), { recursive: true });
  await writeFile(
    stateFile,
    JSON.stringify({
      version: "1",
      links: {
        "@scope/lib": {
          version: "1.0.0",
          contentHash: "a1b2c3d4",
          linkedAt: "2026-01-01T00:00:00.000Z",
          sourcePath: "/source/@scope/lib",
          backupExists: false,
          packageManager: "npm",
        },
        "latest-lib": {
          version: "latest",
          contentHash: "a1b2c3d4",
          linkedAt: "2026-01-01T00:00:00.000Z",
          sourcePath: "/source/latest-lib",
          backupExists: false,
          packageManager: "npm",
        },
      },
    }),
  );

  expect([...read(stateFile).keys()]).toEqual(["@scope/lib"]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('"latest-lib"');
});
