import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../index.js";

const apiDoc = join(import.meta.dirname, "..", "..", "docs", "api.md");

async function documentedHeadings(): Promise<{ names: Set<string>; callables: Set<string> }> {
  const doc = await readFile(apiDoc, "utf-8");
  const names = new Set<string>();
  const callables = new Set<string>();
  for (const match of doc.matchAll(/^### `([A-Za-z_]+)(\()?/gm)) {
    const [, name, call] = match;
    if (name === undefined) continue;
    names.add(name);
    if (call !== undefined) callables.add(name);
  }
  return { names, callables };
}

describe("public API", () => {
  it("documents every runtime export of knarr in docs/api.md", async () => {
    const { names } = await documentedHeadings();
    const undocumented = Object.keys(api).filter((name) => !names.has(name));
    expect(undocumented).toEqual([]);
  });

  it("exports every function docs/api.md documents", async () => {
    const { callables } = await documentedHeadings();
    const exported = new Set(Object.keys(api));
    const missing = [...callables].filter((name) => !exported.has(name));
    expect(missing).toEqual([]);
  });
});
