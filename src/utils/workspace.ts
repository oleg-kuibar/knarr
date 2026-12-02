import { readFile, readdir } from "node:fs/promises";
import { join, dirname, posix, resolve, relative } from "node:path";
import picomatch from "picomatch";
import { exists } from "./fs.js";
import { normalizePath } from "./paths.js";
import type { OwnRecord, PackageJson } from "../types.js";
import { asPackageJson, isJsonObject, ownRecord, readJsonObject, type JsonObject } from "./json.js";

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

/**
 * Parse pnpm-workspace.yaml for catalog definitions.
 * Handles the flat key-value structure that catalogs use:
 *
 *   catalog:          (default catalog)
 *     react: ^18.0.0
 *
 *   catalogs:         (named catalogs)
 *     react17:
 *       react: ^17.0.0
 *
 * This is a minimal line-by-line parser — no YAML library needed since
 * catalogs only use flat string key-value pairs (no anchors, multiline, etc).
 */
export async function parseCatalogs(workspaceRoot: string): Promise<Catalogs> {
  const result: Catalogs = { default: ownRecord(), named: ownRecord() };
  const filePath = join(workspaceRoot, "pnpm-workspace.yaml");

  let content: string;
  try {
    content = await readFile(filePath, "utf-8");
  } catch {
    return result;
  }

  const lines = content.split(/\r?\n/);

  let state: "top" | "default-catalog" | "named-catalogs" = "top";
  let headerIndent: number | null = null;
  let currentNamedCatalog: OwnRecord<string> | undefined;

  for (const line of lines) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      state = line.startsWith("catalog:")
        ? "default-catalog"
        : line.startsWith("catalogs:") ? "named-catalogs" : "top";
      headerIndent = null;
      currentNamedCatalog = undefined;
      continue;
    }

    if (state === "default-catalog") {
      const kv = parseKeyValue(line);
      if (kv) result.default[kv[0]] = kv[1];
      continue;
    }

    if (state === "named-catalogs") {
      headerIndent ??= indent;
      if (indent <= headerIndent) {
        const trimmed = line.trim();
        currentNamedCatalog = trimmed.endsWith(":") ? ownRecord() : undefined;
        if (currentNamedCatalog) result.named[trimmed.slice(0, -1)] = currentNamedCatalog;
        continue;
      }
      const kv = parseKeyValue(line);
      if (kv && currentNamedCatalog) currentNamedCatalog[kv[0]] = kv[1];
    }
  }

  return result;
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
    const allPatterns = await parsePnpmWorkspacePackages(pnpmRoot);
    const positive = allPatterns.filter((p) => !p.startsWith("!"));
    const negations = allPatterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    if (positive.length > 0) {
      return resolveWorkspaceGlobs(pnpmRoot, positive, negations);
    }
  }

  // Fall back to npm/yarn workspaces field in package.json
  const rootDir = pnpmRoot ?? await findPackageJsonWorkspaceRoot(startDir);
  if (!rootDir) return [];

  try {
    const workspaces = workspacePatterns(await readJsonObject(join(rootDir, "package.json")));
    if (workspaces.length === 0) return [];
    const positive = workspaces.filter((p) => !p.startsWith("!"));
    const negations = workspaces.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    return resolveWorkspaceGlobs(rootDir, positive, negations);
  } catch {
    return [];
  }
}

function parseFlowSequence(body: string): string[] {
  return body
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter((item) => item !== "");
}

/**
 * Parse pnpm-workspace.yaml for the `packages:` field, in block or flow style.
 * Returns glob patterns like ["packages/*", "apps/*"].
 * Negation patterns (e.g., "!packages/internal") are preserved.
 */
async function parsePnpmWorkspacePackages(workspaceRoot: string): Promise<string[]> {
  const filePath = join(workspaceRoot, "pnpm-workspace.yaml");
  let content: string;
  try {
    content = await readFile(filePath, "utf-8");
  } catch {
    return [];
  }

  const patterns: string[] = [];
  let inPackages = false;

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const flowSequence = trimmed.match(/^packages:\s*\[(.*)\]$/);
      if (flowSequence) {
        patterns.push(...parseFlowSequence(flowSequence[1] ?? ""));
        inPackages = false;
        continue;
      }
      inPackages = trimmed === "packages:";
      continue;
    }

    if (inPackages && indent >= 2) {
      // Lines like `  - "packages/*"` or `  - packages/*`
      const match = trimmed.match(/^-\s+["']?([^"']+)["']?$/);
      if (match?.[1]) {
        patterns.push(match[1]);
      }
    }
  }

  return patterns;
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
 * Resolve workspace glob patterns to actual package directories.
 * Each pattern like "packages/*" is expanded to actual directories containing package.json.
 * Negation patterns (e.g., "packages/internal") are excluded from the results.
 */
async function resolveWorkspaceGlobs(rootDir: string, patterns: string[], negations: string[] = []): Promise<string[]> {
  const results: string[] = [];

  for (const pattern of patterns) {
    // If pattern has a wildcard, expand it
    if (pattern.includes("*")) {
      // Find the static prefix before the first wildcard
      const parts = pattern.split("/");
      let staticPrefix = rootDir;
      const globParts: string[] = [];
      let foundGlob = false;
      for (const part of parts) {
        if (foundGlob || part.includes("*")) {
          foundGlob = true;
          globParts.push(part);
        } else {
          staticPrefix = join(staticPrefix, part);
        }
      }

      if (globParts.length === 1 && globParts[0] === "*") {
        // Simple case: "packages/*" → list immediate subdirs
        try {
          const entries = await readdir(staticPrefix, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const pkgDir = join(staticPrefix, entry.name);
              if (await exists(join(pkgDir, "package.json"))) {
                results.push(pkgDir);
              }
            }
          }
        } catch {
          // directory doesn't exist
        }
      } else {
        // Complex glob: use picomatch
        const isMatch = picomatch(pattern);
        const candidates = await collectDirs(rootDir, 8);
        for (const candidate of candidates) {
          const rel = normalizePath(relative(rootDir, candidate));
          if (isMatch(rel) && await exists(join(candidate, "package.json"))) {
            results.push(candidate);
          }
        }
      }
    } else {
      // Literal path
      const pkgDir = resolve(rootDir, pattern);
      if (await exists(join(pkgDir, "package.json"))) {
        results.push(pkgDir);
      }
    }
  }

  const unique = [...new Set(results)];
  if (negations.length === 0) return unique;

  // Apply negation patterns to filter out excluded directories
  const isExcluded = picomatch(negations);
  return unique.filter((dir) => {
    const rel = normalizePath(relative(rootDir, dir));
    return !isExcluded(rel);
  });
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

/** Parse a YAML key-value line like `  react: ^18.0.0` */
function parseKeyValue(line: string): [string, string] | null {
  const trimmed = line.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) return null;
  const key = trimmed.slice(0, colonIdx).trim();
  const value = stripYamlInlineComment(trimmed.slice(colonIdx + 1)).trim();
  if (!key || !value) return null;
  // Remove optional quotes around key and value
  const unquotedKey = key.replace(/^["']|["']$/g, "");
  const unquoted = value.replace(/^["']|["']$/g, "");
  return [unquotedKey, unquoted];
}

function stripYamlInlineComment(value: string): string {
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if ((char === "\"" || char === "'") && value[i - 1] !== "\\") {
      quote = quote === char ? null : quote ?? char;
      continue;
    }
    if (!quote && char === "#" && (i === 0 || /\s/.test(value[i - 1] ?? ""))) {
      return value.slice(0, i);
    }
  }
  return value;
}
