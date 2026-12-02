import { readFile, readdir } from "node:fs/promises";
import { join, dirname, posix, resolve, relative } from "node:path";
import picomatch from "picomatch";
import { exists } from "./fs.js";
import { normalizePath } from "./paths.js";
import type { OwnRecord, PackageJson } from "../types.js";
import { asPackageJson, isJsonObject, ownRecord, readJsonObject, type JsonObject } from "./json.js";
import { parseYaml, type YamlValue } from "./yaml.js";

export interface WorkspacePackage {
  name: string;
  version: string;
  dir: string;
  pkg: PackageJson;
}

export interface WorkspaceGraph {
  packages: WorkspacePackage[];
  /** Map of package name → Set of in-workspace dependency names */
  adjacency: Map<string, Set<string>>;
}

export interface Catalogs {
  default: OwnRecord<string>;
  named: OwnRecord<OwnRecord<string>>;
}

/**
 * Walk up from startDir looking for pnpm-workspace.yaml.
 * Returns the directory containing it, or null if not found.
 */
export async function findWorkspaceRoot(startDir: string): Promise<string | null> {
  let dir = startDir;
  for (;;) {
    if (await exists(join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Find a workspace root for package discovery. Prefer pnpm-workspace.yaml, then
 * fall back to npm/Yarn-style package.json#workspaces.
 */
/** The directory whose install owns the virtual store this project links into: its workspace root, or itself. */
export async function findInstallRoot(projectDir: string): Promise<string> {
  return (await findWorkspaceRoot(projectDir)) ?? (await findClaimingWorkspaceRoot(projectDir)) ?? projectDir;
}

export async function findWorkspacePackageRoot(startDir: string): Promise<string | null> {
  return (await findWorkspaceRoot(startDir)) ?? await findPackageJsonWorkspaceRoot(startDir);
}

/** The catalogs `catalog:` specifiers resolve against, from pnpm-workspace.yaml. */
export async function parseCatalogs(workspaceRoot: string): Promise<Catalogs> {
  const manifest = await readPnpmWorkspaceManifest(workspaceRoot);
  const named: Catalogs["named"] = ownRecord();
  const catalogs = manifest.get("catalogs");
  if (catalogs instanceof Map) {
    for (const [name, entries] of catalogs) named[name] = stringEntries(entries);
  }
  const unnamed = manifest.get("catalog");
  return { default: unnamed === undefined ? (named["default"] ?? ownRecord()) : stringEntries(unnamed), named };
}

function stringEntries(value: YamlValue): OwnRecord<string> {
  const entries: OwnRecord<string> = ownRecord();
  if (!(value instanceof Map)) return entries;
  for (const [key, entry] of value) {
    if (typeof entry === "string" && entry !== "") entries[key] = entry;
  }
  return entries;
}

async function readPnpmWorkspaceManifest(workspaceRoot: string): Promise<Map<string, YamlValue>> {
  const content = await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf-8").catch(() => "");
  const manifest = parseYaml(content);
  return manifest instanceof Map ? manifest : new Map<string, YamlValue>();
}

/**
 * Find all workspace package directories.
 * Supports pnpm (pnpm-workspace.yaml) and npm/yarn (package.json workspaces field).
 * Returns absolute paths to directories that contain a package.json.
 */
export async function findWorkspacePackages(startDir: string): Promise<string[]> {
  // Try pnpm-workspace.yaml first
  const pnpmRoot = await findWorkspaceRoot(startDir);
  if (pnpmRoot) {
    const packages = (await readPnpmWorkspaceManifest(pnpmRoot)).get("packages");
    const patterns = Array.isArray(packages) ? packages.filter((p): p is string => typeof p === "string") : [];
    if (patterns.some((p) => !p.startsWith("!"))) return resolveWorkspaceGlobs(pnpmRoot, patterns);
  }

  // Fall back to npm/yarn workspaces field in package.json
  const rootDir = pnpmRoot ?? await findPackageJsonWorkspaceRoot(startDir);
  if (!rootDir) return [];

  try {
    const workspaces = workspacePatterns(await readJsonObject(join(rootDir, "package.json")));
    return await resolveWorkspaceGlobs(rootDir, workspaces);
  } catch {
    return [];
  }
}

function workspacePatterns(rootPkg: JsonObject): string[] {
  const field = rootPkg["workspaces"];
  const list: unknown = Array.isArray(field) ? field : isJsonObject(field) ? field["packages"] : [];
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
}

/**
 * The npm or Yarn workspace root whose `package.json#workspaces` lists
 * `packageDir`, found as npm finds it: the nearest ancestor that claims it.
 */
export async function findClaimingWorkspaceRoot(packageDir: string): Promise<string | null> {
  for (let dir = dirname(packageDir); ; dir = dirname(dir)) {
    const patterns = await readJsonObject(join(dir, "package.json")).then(workspacePatterns, () => []);
    if (listsWorkspace(normalizePath(relative(dir, packageDir)), patterns)) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function listsWorkspace(rel: string, patterns: string[]): boolean {
  const included: string[] = [];
  let excluded: string[] = [];
  for (const raw of patterns) {
    const bangs = raw.length - raw.replace(/^!+/, "").length;
    const pattern = posix.normalize(raw.slice(bangs).replace(/^\.?\/+/, "")).replace(/\/+$/, "");
    if (bangs % 2 === 1) {
      excluded.push(pattern);
    } else {
      excluded = excluded.filter((negated) => !picomatch(negated)(pattern));
      included.push(pattern);
    }
  }
  if (included.length === 0 || !picomatch(included)(rel)) return false;
  return excluded.length === 0 || !picomatch(excluded)(rel);
}

/**
 * Walk up from startDir looking for a package.json with a `workspaces` field.
 */
async function findPackageJsonWorkspaceRoot(startDir: string): Promise<string | null> {
  let dir = startDir;
  for (;;) {
    try {
      const pkg = await readJsonObject(join(dir, "package.json"));
      if (pkg["workspaces"]) return dir;
    } catch {
      // no package.json at this level
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The directories under `rootDir` that hold a package.json and match the workspace `patterns`.
 */
async function resolveWorkspaceGlobs(rootDir: string, patterns: string[]): Promise<string[]> {
  const isExcluded = picomatch(patterns.filter((p) => p.startsWith("!")).map((p) => cleanPattern(p.slice(1))));
  const found = new Set<string>();

  for (const pattern of patterns.filter((p) => !p.startsWith("!")).map(cleanPattern)) {
    const { base, glob, isGlob } = picomatch.scan(pattern);
    const baseDir = resolve(rootDir, isGlob ? base : pattern);
    const isMatch = isGlob ? picomatch(glob) : null;
    const depth = glob.includes("**") ? 8 : glob.split("/").length;
    const candidates = isMatch
      ? (await collectDirs(baseDir, depth)).filter((dir) => isMatch(normalizePath(relative(baseDir, dir))))
      : [baseDir];
    for (const dir of candidates) {
      if (isExcluded(normalizePath(relative(rootDir, dir)))) continue;
      if (await exists(join(dir, "package.json"))) found.add(dir);
    }
  }

  return [...found];
}

function cleanPattern(pattern: string): string {
  return pattern.replace(/^(?:\.\/+)+(?=.)/, "").replace(/(?<=.)\/+$/, "");
}

/** Collect directories up to a given depth */
async function collectDirs(dir: string, maxDepth: number): Promise<string[]> {
  if (maxDepth <= 0) return [];
  const results: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      results.push(full);
      results.push(...await collectDirs(full, maxDepth - 1));
    }
  } catch {
    // directory doesn't exist or can't be read
  }
  return results;
}

/**
 * Build a workspace dependency graph for topological sorting.
 * Reads all workspace packages and builds an adjacency map of
 * in-workspace dependencies. An optional or peer dependency counts unless it closes a cycle.
 */
export async function buildWorkspaceGraph(
  startDir: string
): Promise<WorkspaceGraph> {
  const dirs = await findWorkspacePackages(startDir);
  const packages: WorkspacePackage[] = [];

  for (const dir of dirs) {
    try {
      const pkg = asPackageJson(await readJsonObject(join(dir, "package.json")));
      if (pkg?.name && pkg.version) {
        packages.push({ name: pkg.name, version: pkg.version, dir, pkg });
      }
    } catch {
      // skip unreadable packages
    }
  }

  const adjacency = new Map<string, Set<string>>(packages.map((wp) => [wp.name, new Set()]));
  const edgesFrom = (fields: readonly DependencyField[]): Edge[] =>
    packages.flatMap((wp) =>
      fields.flatMap((field) =>
        Object.keys(wp.pkg[field] ?? {})
          .filter((dep) => dep !== wp.name && adjacency.has(dep))
          .map((dep): Edge => [wp.name, dep])
      )
    );
  for (const [from, to] of edgesFrom(["dependencies", "devDependencies"])) adjacency.get(from)?.add(to);
  addAcyclicEdges(adjacency, edgesFrom(["optionalDependencies", "peerDependencies"]));

  return { packages, adjacency };
}

type DependencyField = "dependencies" | "devDependencies" | "optionalDependencies" | "peerDependencies";
type Edge = readonly [from: string, to: string];

function reachableFrom(adjacency: Map<string, Set<string>>, start: string, through: (name: string) => boolean): Set<string> {
  const reached = new Set<string>();
  const pending = [...(adjacency.get(start) ?? [])];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (reached.has(name)) continue;
    reached.add(name);
    if (through(name)) pending.push(...(adjacency.get(name) ?? []));
  }
  return reached;
}

function addAcyclicEdges(adjacency: Map<string, Set<string>>, edges: Edge[]): void {
  for (const [from, to] of edges) {
    if (from !== to && !reachableFrom(adjacency, to, () => true).has(from)) adjacency.get(from)?.add(to);
  }
}

/**
 * Return a graph containing only publishable workspace packages.
 * Private packages cannot be pushed by push/dev --all because those commands do
 * not expose the publish --private override. A dependency reached through private
 * packages counts unless it closes a cycle.
 */
export function filterPublishableWorkspaceGraph(
  graph: WorkspaceGraph
): WorkspaceGraph {
  const packages = graph.packages.filter((pkg) => !pkg.pkg.private);
  const names = new Set(packages.map((pkg) => pkg.name));
  const adjacency = new Map<string, Set<string>>();

  for (const pkg of packages) {
    const deps = graph.adjacency.get(pkg.name) ?? new Set<string>();
    adjacency.set(
      pkg.name,
      new Set([...deps].filter((dep) => names.has(dep)))
    );
  }

  addAcyclicEdges(
    adjacency,
    packages.flatMap((pkg) =>
      [...reachableFrom(graph.adjacency, pkg.name, (dep) => !names.has(dep))]
        .filter((dep) => names.has(dep))
        .map((dep): Edge => [pkg.name, dep])
    )
  );

  return { packages, adjacency };
}

/**
 * Build a reverse adjacency map: for each package, which packages depend on it.
 * Used by WatchOrchestrator to trigger cascading rebuilds.
 */
export function buildReverseAdjacency(
  adjacency: Map<string, Set<string>>
): Map<string, Set<string>> {
  const reverse = new Map<string, Set<string>>();
  for (const name of adjacency.keys()) {
    reverse.set(name, new Set());
  }
  for (const [name, deps] of adjacency) {
    for (const dep of deps) {
      let set = reverse.get(dep);
      if (!set) {
        set = new Set();
        reverse.set(dep, set);
      }
      set.add(name);
    }
  }
  return reverse;
}
