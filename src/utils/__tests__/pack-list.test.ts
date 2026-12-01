import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir, platform } from "node:os";
import { resolvePackFiles } from "../pack-list.js";
import { spawnCommand } from "../shell.js";
import { canCreateSymlinks } from "../../__tests__/helpers/symlinks.js";
import type { PackageJson } from "../../types.js";

let tempDir: string;
let previousHome: string | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "KNARR-pack-"));
  previousHome = process.env["KNARR_HOME"];
  process.env["KNARR_HOME"] = join(tempDir, "knarr-home");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env["KNARR_HOME"];
  else process.env["KNARR_HOME"] = previousHome;
  await rm(tempDir, { recursive: true, force: true });
});

async function writeTree(dir: string, tree: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(tree)) {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

function toRelative(dir: string, files: string[]): string[] {
  return files.map((file) => relative(dir, file).split("\\").join("/")).sort();
}

describe("resolvePackFiles", () => {
  it("always includes package.json", async () => {
    await writeFile(join(tempDir, "package.json"), "{}");
    const pkg: PackageJson = { name: "test", version: "1.0.0" };
    const files = await resolvePackFiles(tempDir, pkg);
    expect(files.some((f) => f.endsWith("package.json"))).toBe(true);
  });

  it("returns absolute paths", async () => {
    await writeFile(join(tempDir, "package.json"), "{}");
    await writeFile(join(tempDir, "index.js"), "");
    const pkg: PackageJson = { name: "test", version: "1.0.0" };
    const files = await resolvePackFiles(tempDir, pkg);
    expect(files).toContain(join(tempDir, "index.js"));
  });

  it("uses files field when present", async () => {
    await writeTree(tempDir, {
      "package.json": "{}",
      "dist/index.js": "",
      "src/index.ts": "",
    });

    const pkg: PackageJson = { name: "test", version: "1.0.0", files: ["dist"] };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));

    expect(rels).toContain("dist/index.js");
    expect(rels.every((r) => !r.startsWith("src"))).toBe(true);
  });

  it("includes README.md and LICENSE even with files field", async () => {
    await writeTree(tempDir, {
      "package.json": "{}",
      "README.md": "# hello",
      LICENSE: "MIT",
      "dist/index.js": "",
    });

    const pkg: PackageJson = { name: "test", version: "1.0.0", files: ["dist"] };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));

    expect(rels).toContain("README.md");
    expect(rels).toContain("LICENSE");
  });

  it("deduplicates files", async () => {
    await writeTree(tempDir, { "package.json": "{}", "dist/index.js": "" });

    const pkg: PackageJson = {
      name: "test",
      version: "1.0.0",
      files: ["dist", "dist/index.js"],
    };
    const files = await resolvePackFiles(tempDir, pkg);
    expect(files.length).toBe(new Set(files).size);
  });

  it("skips non-existent paths in files field", async () => {
    await writeFile(join(tempDir, "package.json"), "{}");

    const pkg: PackageJson = {
      name: "test",
      version: "1.0.0",
      files: ["does-not-exist", "also-missing"],
    };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));
    expect(rels).toEqual(["package.json"]);
  });

  it("resolves glob patterns in files field", async () => {
    await writeTree(tempDir, {
      "package.json": "{}",
      "dist/index.js": "",
      "dist/utils.js": "",
      "dist/types.d.ts": "",
      "src/index.ts": "",
    });

    const pkg: PackageJson = {
      name: "test",
      version: "1.0.0",
      files: ["dist/**/*.js"],
    };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));

    expect(rels).toContain("dist/index.js");
    expect(rels).toContain("dist/utils.js");
    expect(rels).not.toContain("dist/types.d.ts");
    expect(rels).not.toContain("src/index.ts");
  });

  it("includes nested node_modules when files field is set", async () => {
    await writeTree(tempDir, {
      "package.json": "{}",
      "dist/index.js": "",
      "dist/node_modules/polyfill/index.js": "",
    });

    const pkg: PackageJson = { name: "test", version: "1.0.0", files: ["dist"] };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));

    expect(rels).toContain("dist/index.js");
    expect(rels).toContain("dist/node_modules/polyfill/index.js");
  });

  it("excludes top-level node_modules and lockfiles from a directory with no package.json", async () => {
    const publishDir = join(tempDir, "build-output");
    await writeTree(publishDir, {
      "index.js": "",
      "node_modules/dep/x.js": "",
      "package-lock.json": "{}",
      "pnpm-lock.yaml": "",
      ".npmrc": "//registry.npmjs.org/:_authToken=SECRET",
    });

    const pkg: PackageJson = { name: "test", version: "1.0.0" };
    const rels = toRelative(publishDir, await resolvePackFiles(publishDir, pkg));

    expect(rels).toEqual(["index.js"]);
  });

  it("never publishes the library's own .knarr state and backups", async () => {
    await writeTree(tempDir, {
      "package.json": JSON.stringify({ name: "lib-and-consumer", version: "1.0.0" }),
      "index.js": "",
      ".knarr/state.json": "{}",
      ".knarr/backups/dep/package.json": "{}",
    });

    const pkg: PackageJson = { name: "lib-and-consumer", version: "1.0.0" };
    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));

    expect(rels).toEqual(["index.js", "package.json"]);
  });
});

interface PackCase {
  name: string;
  pkg: PackageJson;
  tree: Record<string, string>;
  linkOutside?: { name: string; tree: Record<string, string> };
  workspaceRoot?: { workspaces: string[] | { packages: string[] }; at: string; tree: Record<string, string> };
}

const canLinkDirectories = platform() === "win32" || canCreateSymlinks;

const PACK_CASES: PackCase[] = [
  {
    name: "D1 negated files entry",
    pkg: { name: "d1", version: "1.0.0", files: ["dist", "!dist/*.map"] },
    tree: {
      "dist/a.js": "a",
      "dist/a.js.map": "map",
      "src/secret.ts": "src",
      ".env": "TOKEN=abc",
      "README.md": "# d1",
    },
  },
  {
    name: "D2 files field with main, bin, nested .npmignore and a token in dist",
    pkg: {
      name: "d2",
      version: "1.0.0",
      files: ["dist"],
      main: "lib/main.js",
      bin: { d2: "bin/cli.js" },
    },
    tree: {
      "readme.md": "# d2",
      "LICENSE.md": "MIT",
      "NOTICE": "notice",
      "lib/main.js": "main",
      "bin/cli.js": "cli",
      "dist/a.js": "a",
      "dist/a.d.ts": "d",
      "dist/.npmrc": "//registry.npmjs.org/:_authToken=SECRET",
      "dist/.npmignore": "*.d.ts\n",
      "dist/sub/b.js": "b",
      "dist/sub/b.test.js": "t",
      "dist/sub/.npmignore": "*.test.js\n",
    },
  },
  {
    name: "D2b shorthand string bin",
    pkg: { name: "d2b", version: "1.0.0", files: ["dist"], bin: "cli.js" },
    tree: { "cli.js": "cli", "dist/a.js": "a" },
  },
  {
    name: "D3 anchored and nested .npmignore patterns with no files field",
    pkg: { name: "d3", version: "1.0.0" },
    tree: {
      ".npmignore": "/src\n*.log\n",
      ".npmrc": "//registry.npmjs.org/:_authToken=SECRET",
      "index.js": "i",
      "src/a.ts": "a",
      "lib/src/keep.js": "keep",
      "logs/debug.log": "l",
      "test/spec.js": "s",
      "coverage/lcov.info": "c",
      "package-lock.json": "{}",
      "npm-debug.log": "d",
      "index.js.orig": "o",
      ".DS_Store": "ds",
      "deep/nested/x.log": "x",
    },
  },
  {
    name: "D4 files entry reached through a link out of the package",
    pkg: { name: "d4", version: "1.0.0", files: ["dist", "outside/secret.txt"] },
    tree: { "dist/a.js": "a" },
    linkOutside: { name: "outside", tree: { "secret.txt": "SECRET" } },
  },
  {
    name: "D5 files entry whose case differs from the directory",
    pkg: { name: "d5", version: "1.0.0", files: ["Dist"] },
    tree: { "dist/a.js": "a" },
  },
  {
    name: "negation re-including a file under an ignored directory",
    pkg: { name: "neg", version: "1.0.0" },
    tree: {
      ".npmignore": "lib\n!lib/important.js\ntest\n!test/fixtures/**\n",
      "index.js": "i",
      "lib/a.js": "a",
      "lib/important.js": "i",
      "test/spec.js": "s",
      "test/fixtures/data.json": "{}",
    },
  },
  {
    name: "slash-free .npmignore rules matched against nested directories",
    pkg: { name: "base", version: "1.0.0" },
    tree: {
      ".npmignore": "build\n!build/keep.js\n*.tmp\nnested/\n",
      "index.js": "i",
      "build/a.js": "a",
      "build/keep.js": "k",
      "build/deeper/c.js": "c",
      "lib/build/d.js": "d",
      "nested/e.js": "e",
      "lib/nested/f.js": "f",
      "x.tmp": "x",
      "deep/y.tmp": "y",
    },
  },
  {
    name: ".gitignore fallback when .npmignore is absent",
    pkg: { name: "git", version: "1.0.0" },
    tree: {
      ".gitignore": "secret.js\nignored-dir/\n",
      "index.js": "i",
      "secret.js": "s",
      "ignored-dir/hidden.js": "h",
    },
  },
  {
    name: "files entry escaping the package directory",
    pkg: { name: "esc", version: "1.0.0", files: ["../../etc/passwd", "dist"] },
    tree: { "dist/index.js": "" },
  },
  {
    name: "npm workspace root .gitignore",
    pkg: { name: "ws-a", version: "1.0.0" },
    tree: { "index.js": "i", "secret.env": "TOKEN=abc", "kept.js": "k" },
    workspaceRoot: { workspaces: ["packages/*"], at: "packages/a", tree: { ".gitignore": "secret.env\n" } },
  },
  {
    name: "Yarn-style workspaces object with ignore files between the root and the package",
    pkg: { name: "ws-b", version: "1.0.0" },
    tree: { "index.js": "i", "debug.log": "l", "notes.md": "n" },
    workspaceRoot: {
      workspaces: { packages: ["./packages/group/*/"] },
      at: "packages/group/b",
      tree: { ".gitignore": "*.md\n", "packages/.npmignore": "*.log\n" },
    },
  },
  {
    name: "package that the root's workspaces leave out",
    pkg: { name: "ws-c", version: "1.0.0" },
    tree: { "index.js": "i", "secret.env": "TOKEN=abc" },
    workspaceRoot: { workspaces: ["packages/*", "!packages/c"], at: "packages/c", tree: { ".gitignore": "secret.env\n" } },
  },
  {
    name: "workspace re-included after a negation",
    pkg: { name: "ws-d", version: "1.0.0" },
    tree: { "index.js": "i", "secret.env": "TOKEN=abc" },
    workspaceRoot: {
      workspaces: ["packages/*", "!packages/d", "packages/d"],
      at: "packages/d",
      tree: { ".gitignore": "secret.env\n" },
    },
  },
  {
    name: "workspace pattern with a leading slash",
    pkg: { name: "ws-e", version: "1.0.0" },
    tree: { "index.js": "i", "secret.env": "TOKEN=abc" },
    workspaceRoot: { workspaces: ["/packages/*"], at: "packages/e", tree: { ".gitignore": "secret.env\n" } },
  },
  {
    name: "string bin written with a leading ./",
    pkg: { name: "dotbin", version: "1.0.0", files: ["dist"], bin: "./bin/cli.js" },
    tree: { "dist/index.js": "i", "bin/cli.js": "cli", "src/index.ts": "src" },
  },
];

function npmPackList(cwd: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawnCommand("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`npm pack exited ${String(code)}: ${stderr}`));
        return;
      }
      const reports = JSON.parse(stdout) as { files: { path: string }[] }[];
      const report = reports[0];
      if (!report) {
        reject(new Error(`npm pack reported nothing: ${stdout}`));
        return;
      }
      resolvePromise(report.files.map((f) => f.path.split("\\").join("/")).sort());
    });
  });
}

describe("resolvePackFiles with a malformed manifest", () => {
  it("rejects a files field that isn't an array of strings instead of crashing", async () => {
    await writeTree(tempDir, { "package.json": "{}", "dist/index.js": "" });
    const files: unknown = [1, "dist"];
    const pkg = { name: "bad-files", version: "1.0.0", files } as PackageJson;

    await expect(resolvePackFiles(tempDir, pkg)).rejects.toThrow(/"files" must be an array of strings/);
  });

  it("treats a non-string main as absent", async () => {
    await writeTree(tempDir, { "package.json": "{}", "dist/index.js": "", "lib/x.js": "" });
    const main: unknown = { path: "lib/x.js" };
    const pkg = { name: "bad-main", version: "1.0.0", files: ["dist"], main } as PackageJson;

    const rels = toRelative(tempDir, await resolvePackFiles(tempDir, pkg));
    expect(rels).toEqual(["dist/index.js", "package.json"]);
  });
});

describe("resolvePackFiles matches npm pack", () => {
  for (const packCase of PACK_CASES) {
    const needsLink = packCase.linkOutside !== undefined;
    it.skipIf(needsLink && !canLinkDirectories)(
      packCase.name,
      async () => {
        const root = packCase.workspaceRoot;
        const dir = join(tempDir, root?.at ?? "pkg");
        if (root) {
          await writeTree(tempDir, {
            ...root.tree,
            "package.json": JSON.stringify({ name: "root", private: true, workspaces: root.workspaces }),
          });
        }
        await writeTree(dir, {
          ...packCase.tree,
          "package.json": JSON.stringify(packCase.pkg, null, 2),
        });
        if (packCase.linkOutside) {
          const outside = join(tempDir, "outside-the-package");
          await writeTree(outside, packCase.linkOutside.tree);
          await symlink(
            outside,
            join(dir, packCase.linkOutside.name),
            platform() === "win32" ? "junction" : "dir"
          );
        }

        const knarr = toRelative(dir, await resolvePackFiles(dir, packCase.pkg));

        expect(knarr).toEqual(await npmPackList(dir));
      },
      30_000
    );
  }
});
