import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { objectField, parseJsonObject, stringField } from "../json.js";
import { isSupportedNodeVersion, SUPPORTED_NODE_RANGE } from "../node-version.js";

describe("isSupportedNodeVersion", () => {
  it.each([
    ["22.22.2", true],
    ["22.23.0", true],
    ["24.15.0", true],
    ["24.22.3", true],
    ["26.0.0", true],
    ["27.1.0", true],
    ["22.22.1", false],
    ["22.22.0", false],
    ["22.21.9", false],
    ["23.11.0", false],
    ["24.14.9", false],
    ["25.9.0", false],
    ["20.19.0", false],
    ["", false],
  ])("%s -> %s", (version, expected) => {
    expect(isSupportedNodeVersion(version)).toBe(expected);
  });

  it("matches package.json#engines.node", async () => {
    const raw = await readFile(new URL("../../../package.json", import.meta.url), "utf-8");
    const pkg = parseJsonObject(raw, "package.json");
    expect(stringField(objectField(pkg, "engines") ?? {}, "node")).toBe(SUPPORTED_NODE_RANGE);
  });

  it("accepts the Node.js running the tests (CI runs only supported versions)", () => {
    expect(isSupportedNodeVersion(process.versions.node)).toBe(true);
  });
});
