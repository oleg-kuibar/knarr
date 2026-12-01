import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../index.js";

const repoRoot = join(import.meta.dirname, "..", "..");
const apiDoc = join(repoRoot, "docs", "api.md");
const entry = join(repoRoot, "src", "index.ts");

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

async function documentedTypes(): Promise<Set<string>> {
  const doc = await readFile(apiDoc, "utf-8");
  const declared = [...doc.matchAll(/^(?:interface|type|class) ([A-Za-z_]+)/gm)].map(([, name]) => name);
  return new Set([...(await documentedHeadings()).names, ...declared.filter((n) => n !== undefined)]);
}

async function exportedTypeNames(): Promise<string[]> {
  const source = await readFile(entry, "utf-8");
  return [...source.matchAll(/^export type \{([^}]*)\}/gm)].flatMap(([, list]) =>
    (list ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
  );
}

describe("public API", () => {
  it("documents every runtime export of knarr in docs/api.md", async () => {
    const { names } = await documentedHeadings();
    const undocumented = Object.keys(api).filter((name) => !names.has(name));
    expect(undocumented).toEqual([]);
  });

  it("documents every type export of knarr in docs/api.md", async () => {
    const documented = await documentedTypes();
    const exported = await exportedTypeNames();
    expect(exported.length).toBeGreaterThan(20);
    expect(exported.filter((name) => !documented.has(name))).toEqual([]);
  });

  it("exports every function docs/api.md documents", async () => {
    const { callables } = await documentedHeadings();
    const exported = new Set(Object.keys(api));
    const missing = [...callables].filter((name) => !exported.has(name));
    expect(missing).toEqual([]);
  });
});
