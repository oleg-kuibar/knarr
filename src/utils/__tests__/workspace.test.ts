import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import {
  buildWorkspaceGraph,
  filterPublishableWorkspaceGraph,
  findWorkspacePackages,
  parseCatalogs,
} from "../workspace.js";
import { normalizePath } from "../paths.js";
import type { WorkspaceGraph } from "../workspace.js";
import { createWorkspace } from "../../__tests__/helpers/workspace.js";

describe("filterPublishableWorkspaceGraph", () => {
  it("removes private packages and edges to them", () => {
    const graph: WorkspaceGraph = {
      packages: [
        {
          name: "public-lib",
          version: "1.0.0",
          dir: "/repo/packages/public-lib",
          pkg: { name: "public-lib", version: "1.0.0" },
        },
        {
          name: "private-app",
          version: "1.0.0",
          dir: "/repo/apps/private-app",
          pkg: { name: "private-app", version: "1.0.0", private: true },
        },
      ],
      adjacency: new Map([
        ["public-lib", new Set(["private-app"])],
        ["private-app", new Set(["public-lib"])],
      ]),
    };

    const filtered = filterPublishableWorkspaceGraph(graph);

    expect(filtered.packages.map((pkg) => pkg.name)).toEqual(["public-lib"]);
    expect([...filtered.adjacency.get("public-lib")!]).toEqual([]);
  });
});

describe("buildWorkspaceGraph", () => {
  it("finds packages listed by a flow-style pnpm-workspace.yaml", async () => {
    const root = await createWorkspace([{ name: "a" }, { name: "b" }]);
    try {
      await writeFile(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']\n");

      const graph = await buildWorkspaceGraph(root);

      expect(graph.packages.map((pkg) => pkg.name).sort()).toEqual(["a", "b"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("findWorkspacePackages", () => {
  it.each([
    ["a list at the key's indent", "packages:\n- packages/*\n", ["packages/a", "packages/lib"]],
    ["comments", "packages: # all\n  - packages/* # libs\n", ["packages/a", "packages/lib"]],
    ["a quoted key", '"packages":\n  - packages/*\n', ["packages/a", "packages/lib"]],
    ["a flow list over lines", "packages: [\n  'packages/*'\n]\n", ["packages/a", "packages/lib"]],
    ["a trailing slash", "packages:\n  - ./packages/*/\n", ["packages/a", "packages/lib"]],
    ["braces", 'packages:\n  - "{packages,apps}/*"\n', ["apps/web", "packages/a", "packages/lib"]],
    ["a class", "packages:\n  - packages/[lm]*\n", ["packages/lib"]],
    ["a question mark", "packages:\n  - packages/?\n", ["packages/a"]],
    ["a glob in the middle", "packages:\n  - packages/*/nested\n", ["packages/a/nested"]],
    ["a double star", "packages:\n  - packages/**\n", ["packages/a", "packages/a/nested", "packages/lib"]],
    ["a name", "packages:\n  - apps/web\n", ["apps/web"]],
    ["a later negation", "packages:\n  - packages/*\n  - '!packages/a'\n", ["packages/lib"]],
    ["an earlier negation", "packages:\n  - '!**/nested'\n  - packages/**\n", ["packages/a", "packages/lib"]],
  ])("resolves packages listed with %s", async (_label, manifest, expected) => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-"));
    try {
      for (const dir of ["packages/a", "packages/a/nested", "packages/lib", "packages/.hidden", "apps/web"]) {
        await mkdir(join(root, dir), { recursive: true });
        await writeFile(join(root, dir, "package.json"), "{}");
      }
      await mkdir(join(root, "packages", "empty"));
      await writeFile(join(root, "pnpm-workspace.yaml"), manifest);

      const found = await findWorkspacePackages(root);

      expect(found.map((dir) => normalizePath(relative(root, dir))).sort()).toEqual(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseCatalogs", () => {
  it.each([
    ["a list at the key's indent before it", "packages:\n- a\ncatalog:\n  dep: ^1.0.0\n"],
    ["a comment after the key", "catalog: # shared\n  dep: ^1.0.0\n"],
    ["a flow map", "catalog: { dep: ^1.0.0 }\n"],
    ["quoted keys", "'catalog':\n  \"dep\": '^1.0.0'\n"],
    ["a catalog named default", "catalogs:\n  default:\n    dep: ^1.0.0\n"],
  ])("reads the default catalog from %s", async (_label, manifest) => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-"));
    try {
      await writeFile(join(root, "pnpm-workspace.yaml"), manifest);

      expect((await parseCatalogs(root)).default["dep"]).toBe("^1.0.0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("strips inline comments from catalog versions", async () => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-"));
    try {
      await writeFile(
        join(root, "pnpm-workspace.yaml"),
        [
          "packages:",
          "  - packages/*",
          "catalog:",
          "  react: ^19.0.0 # default catalog comment",
          '  "@scope/pkg": ^1.0.0',
          "  hashy: \"npm:pkg#tag\" # keep quoted hash",
          "catalogs:",
          "  legacy:",
          "    react: ^18.0.0 # named catalog comment",
          '    "@scope/pkg": ^0.9.0',
          "",
        ].join("\n")
      );

      const catalogs = await parseCatalogs(root);

      expect(catalogs.default.react).toBe("^19.0.0");
      expect(catalogs.default["@scope/pkg"]).toBe("^1.0.0");
      expect(catalogs.default.hashy).toBe("npm:pkg#tag");
      expect(catalogs.named.legacy?.react).toBe("^18.0.0");
      expect(catalogs.named.legacy?.["@scope/pkg"]).toBe("^0.9.0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([1, 4, 8])("reads catalogs indented with %i spaces", async (width) => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-indent-"));
    const pad = (level: number) => " ".repeat(width * level);
    try {
      await writeFile(
        join(root, "pnpm-workspace.yaml"),
        [
          "catalog:",
          `${pad(1)}react: ^19.0.0`,
          "catalogs:",
          `${pad(1)}legacy:`,
          `${pad(2)}react: ^18.0.0`,
          `${pad(2)}lodash: ^3.0.0`,
          `${pad(1)}next:`,
          `${pad(2)}react: ^20.0.0`,
          "overrides:",
          `${pad(1)}left: ^1.0.0`,
          "",
        ].join("\n")
      );

      const catalogs = await parseCatalogs(root);

      expect({ ...catalogs.default }).toEqual({ react: "^19.0.0" });
      expect({ ...catalogs.named.legacy }).toEqual({ react: "^18.0.0", lodash: "^3.0.0" });
      expect({ ...catalogs.named.next }).toEqual({ react: "^20.0.0" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseCatalogs prototype safety", () => {
  it("stores __proto__/constructor catalog names and keys as plain data", async () => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-proto-"));
    try {
      await writeFile(
        join(root, "pnpm-workspace.yaml"),
        [
          "catalog:",
          "  __proto__: ^6.6.6",
          "  constructor: ^1.0.0",
          "catalogs:",
          "  __proto__:",
          "    polluted: yes",
          "",
        ].join("\n")
      );

      const catalogs = await parseCatalogs(root);

      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty("polluted");
      // Keys are stored as plain data and looked up without the prototype chain.
      expect(Object.getOwnPropertyDescriptor(catalogs.default, "__proto__")?.value).toBe("^6.6.6");
      expect(catalogs.default["constructor"]).toBe("^1.0.0");
      expect(catalogs.default["toString"]).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseCatalogs named-catalog prototype safety", () => {
  it("does not let a __proto__ catalog make unknown catalog names resolve", async () => {
    const root = await mkdtemp(join(tmpdir(), "KNARR-workspace-proto2-"));
    try {
      await writeFile(
        join(root, "pnpm-workspace.yaml"),
        ["catalogs:", "  __proto__:", "    react: ^0.0.1", ""].join("\n")
      );

      const catalogs = await parseCatalogs(root);

      // With a plain {} map, the "__proto__" catalog became the map's prototype,
      // so the non-existent catalog "react" resolved to "^0.0.1".
      expect(catalogs.named["react"]).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(catalogs.named, "__proto__")?.value).toEqual({ react: "^0.0.1" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
