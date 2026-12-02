import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

export interface WorkspacePackageSpec {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  private?: boolean;
  knarr?: Record<string, unknown>;
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

export async function createWorkspace(specs: WorkspacePackageSpec[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "KNARR-ws-"));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "ws-root", private: true }));
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  for (const spec of specs) {
    const dir = workspacePackageDir(root, spec.name);
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist", "index.js"), `module.exports = ${JSON.stringify(spec.name)};\n`);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: spec.name,
        version: "1.0.0",
        main: "dist/index.js",
        files: ["dist"],
        ...(spec.private ? { private: true } : {}),
        ...Object.fromEntries(DEPENDENCY_FIELDS.flatMap((field) => (spec[field] ? [[field, spec[field]]] : []))),
        ...(spec.scripts ? { scripts: spec.scripts } : {}),
        ...(spec.knarr ? { knarr: spec.knarr } : {}),
      })
    );
  }
  return root;
}

export function workspacePackageDir(root: string, name: string): string {
  return join(root, "packages", name);
}
