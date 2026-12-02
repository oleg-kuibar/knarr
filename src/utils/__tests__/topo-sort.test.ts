import { describe, expect, it } from "vitest";
import { CycleError, topoSort } from "../topo-sort.js";

function graph(edges: Record<string, string[]>): Map<string, Set<string>> {
  return new Map(Object.entries(edges).map(([node, deps]) => [node, new Set(deps)]));
}

function cycleOf(edges: Record<string, string[]>): CycleError {
  try {
    topoSort(graph(edges));
  } catch (err) {
    if (err instanceof CycleError) return err;
    throw err;
  }
  throw new Error("expected a CycleError");
}

describe("topoSort", () => {
  it("orders dependencies before their dependents", () => {
    expect(
      topoSort(graph({ ui: ["core", "utils"], utils: ["core"], core: [], external: ["react"] }))
    ).toEqual(["core", "external", "utils", "ui"]);
  });

  it("names only the nodes on the cycle, not the packages that depend on it", () => {
    const error = cycleOf({
      "@bt/core": ["@bt/utils"],
      "@bt/ui": ["@bt/core", "@bt/utils"],
      "@bt/utils": ["@bt/core"],
    });

    expect(error.message).toBe("Dependency cycle detected: @bt/core → @bt/utils → @bt/core");
    expect(error.cycle).toEqual(["@bt/core", "@bt/utils", "@bt/core"]);
  });

  it("finds the cycle when the first unsorted package only depends on it", () => {
    expect(cycleOf({ app: ["a"], a: ["b"], b: ["c"], c: ["a"] }).cycle).toEqual(["a", "b", "c", "a"]);
  });

  it("reports a package that depends on itself", () => {
    expect(cycleOf({ a: ["a"] }).message).toBe("Dependency cycle detected: a → a");
  });
});
