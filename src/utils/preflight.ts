import { readFile } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";
import { consola } from "./console.js";
import { verbose } from "./logger.js";
import { objectField, parseJsonObject, stringField } from "./json.js";
import type { JsonObject } from "./json.js";
import { isNodeError } from "./fs.js";
import { resolvePackFiles } from "./pack-list.js";
import { normalizePath } from "./paths.js";

const CODES = [
  "NO_PACKAGE_JSON",
  "INVALID_PACKAGE_JSON",
  "EMPTY_FILES",
  "MISSING_PATH",
  "EXPORTS_PATH_MISSING",
  "BIN_PATH_MISSING",
  "TYPES_CONDITION_ORDER",
] as const;

export type PreflightCode = (typeof CODES)[number];

/** Every code `runPreflightChecks` can emit. `docs/commands.md` lists the same set. */
export const PREFLIGHT_CODES: readonly PreflightCode[] = CODES;

export type PreflightSeverity = "warn" | "error";

/** How a publish reacts to pre-flight errors. Omitted means no checks at all. */
export type PreflightMode = "report" | "enforce";

export interface PreflightIssue {
  code: PreflightCode;
  severity: PreflightSeverity;
  message: string;
}

/** Thrown when `preflight: "enforce"` finds an error, before anything is written. */
export class PreflightError extends Error {
  readonly issues: PreflightIssue[];

  constructor(message: string, issues: PreflightIssue[]) {
    super(message);
    this.name = "PreflightError";
    this.issues = issues;
  }
}

export function preflightMode(
  check: boolean,
  watching: boolean
): PreflightMode | undefined {
  if (!check) return undefined;
  return watching ? "report" : "enforce";
}

export function blockingPreflightIssues(
  issues: readonly PreflightIssue[]
): PreflightIssue[] {
  return issues.filter((issue) => issue.severity === "error");
}

/**
 * Run pre-flight validation checks on a package before publishing.
 * Checks entry points, exports, types, and bin paths are in the files `npm pack` publishes.
 * Returns an array of issues found (empty = all good).
 */
export async function runPreflightChecks(
  packageDir: string
): Promise<PreflightIssue[]> {
  const issues: PreflightIssue[] = [];

  let sourceContent: string;
  try {
    sourceContent = await readFile(join(packageDir, "package.json"), "utf-8");
  } catch {
    issues.push({
      code: "NO_PACKAGE_JSON",
      severity: "error",
      message: "No package.json found",
    });
    return issues;
  }

  let source: JsonObject;
  try {
    source = parseJsonObject(sourceContent, "package.json");
  } catch {
    issues.push({
      code: "INVALID_PACKAGE_JSON",
      severity: "error",
      message: "package.json is not valid JSON",
    });
    return issues;
  }

  const { root, pkg, packManifest } = await resolvePublishTarget(packageDir, source);
  const published = await publishedFiles(root, packManifest, root === packageDir);

  const files = pkg["files"];
  if (!Array.isArray(files) || files.length === 0) {
    issues.push({
      code: "EMPTY_FILES",
      severity: "warn",
      message:
        'No "files" field in package.json — npm will include almost everything. Consider adding a "files" field to control what gets published.',
    });
  }

  for (const { field, candidates } of ENTRY_FIELDS) {
    if (field === "typings" && typeof pkg["types"] === "string") continue;
    checkEntryField(published, pkg, field, candidates, issues);
  }

  const exportsField = pkg["exports"];
  if (isJsonObject(exportsField)) {
    checkExports(published, exportsField, issues);
  } else if (exportsField !== undefined) {
    checkExportValue(published, ".", '"exports"', exportsField, "MISSING_PATH", issues);
  }

  const bin = pkg["bin"];
  if (typeof bin === "string") {
    checkPath(published, bin, "bin", "BIN_PATH_MISSING", issues);
  } else if (isJsonObject(bin)) {
    for (const [name, binPath] of Object.entries(bin)) {
      if (typeof binPath === "string") {
        checkPath(published, binPath, `bin.${name}`, "BIN_PATH_MISSING", issues);
      }
    }
  }

  verbose(`[preflight] ${issues.length} issue(s) found in ${root}`);
  return issues;
}

export async function enforcePreflight(
  packageDir: string,
  mode: PreflightMode
): Promise<PreflightIssue[]> {
  const issues = await runPreflightChecks(packageDir);
  for (const issue of issues) {
    if (issue.severity === "warn") consola.warn(`[${issue.code}] ${issue.message}`);
  }

  const blocking = blockingPreflightIssues(issues);
  if (blocking.length === 0) return issues;

  const detail = blocking
    .map((issue) => `  [${issue.code}] ${issue.message}`)
    .join("\n");
  const header = `Pre-flight checks found ${blocking.length} error(s) in ${packageDir}:\n${detail}`;

  if (mode === "report") {
    consola.error(
      `${header}\nPublishing anyway so the watcher keeps running. Fix the paths and save again.`
    );
    return issues;
  }
  throw new PreflightError(
    `${header}\nFix the paths above, or re-run with --no-check to publish anyway.`,
    blocking
  );
}

/**
 * npm packs a `publishConfig.directory` from that directory, using the
 * package.json it finds there when there is one, and `publishConfig` overrides
 * the path fields. Resolve both, so each declared path is checked against the
 * tree that will actually be published.
 */
async function resolvePublishTarget(
  packageDir: string,
  source: JsonObject
): Promise<{ root: string; pkg: JsonObject; packManifest: JsonObject }> {
  const directory = stringField(
    objectField(source, "publishConfig") ?? {},
    "directory"
  );
  if (directory === undefined) {
    return { root: packageDir, pkg: applyPublishConfigPaths(source), packManifest: source };
  }

  const root = resolve(packageDir, directory);
  let nested: JsonObject | undefined;
  try {
    nested = parseJsonObject(
      await readFile(join(root, "package.json"), "utf-8"),
      "package.json"
    );
  } catch {
    nested = undefined;
  }
  return {
    root,
    pkg: applyPublishConfigPaths(nested ?? source),
    packManifest: nested ?? { ...source, files: undefined },
  };
}

const PUBLISH_CONFIG_PATH_FIELDS = [
  "main",
  "module",
  "exports",
  "types",
  "typings",
  "bin",
] as const;

function applyPublishConfigPaths(pkg: JsonObject): JsonObject {
  const publishConfig = objectField(pkg, "publishConfig");
  if (!publishConfig) return pkg;

  const result: JsonObject = { ...pkg };
  for (const field of PUBLISH_CONFIG_PATH_FIELDS) {
    const override = publishConfig[field];
    if (override !== undefined) result[field] = override;
  }
  return result;
}

type PublishedFiles = ReadonlySet<string>;

async function publishedFiles(
  root: string,
  packManifest: JsonObject,
  workspaceIgnores: boolean
): Promise<PublishedFiles> {
  const files = await resolvePackFiles(root, packManifest, { workspaceIgnores }).catch(
    (err: unknown) => {
      if (isNodeError(err) && err.code === "ENOENT") return [];
      throw err;
    }
  );
  return new Set(files.map((file) => normalizePath(relative(root, file))));
}

function publishedPath(declared: string): string {
  const clean = posix.normalize(normalizePath(declared)).replace(/\/+$/, "");
  return clean === "." ? "" : clean;
}

function isPublishedFile(published: PublishedFiles, declared: string): boolean {
  return published.has(publishedPath(declared));
}

function isPublishedDirectory(published: PublishedFiles, declared: string): boolean {
  const dir = publishedPath(declared);
  if (dir === "") return published.size > 0;
  return [...published].some((file) => file.startsWith(`${dir}/`));
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Node resolves `main` as the path itself, then with a `.js`, `.json` or
 * `.node` extension, then as a directory holding `index` with one of those
 * extensions. TypeScript resolves `types` the same way with `.d.ts`. So
 * `main: "lib"` and `typings: "types/index"` are both valid.
 */
const RUNTIME_ENTRY_CANDIDATES = [
  "",
  ".js",
  ".json",
  ".node",
  "/index.js",
  "/index.json",
  "/index.node",
] as const;

const TYPE_ENTRY_CANDIDATES = ["", ".d.ts", "/index.d.ts"] as const;

/**
 * Metro resolves `react-native` like `main`, but with its own source
 * extensions, each tried with a platform suffix first.
 */
const METRO_EXTENSIONS = [".js", ".jsx", ".ts", ".tsx", ".json", ".mjs", ".cjs"];
const METRO_PLATFORMS = [".ios", ".android", ".native", ""];
const REACT_NATIVE_ENTRY_CANDIDATES = [
  "",
  ...["", "/index"].flatMap((base) =>
    METRO_PLATFORMS.flatMap((platform) => METRO_EXTENSIONS.map((ext) => base + platform + ext))
  ),
];

const ENTRY_FIELDS = [
  { field: "main", candidates: RUNTIME_ENTRY_CANDIDATES },
  { field: "module", candidates: RUNTIME_ENTRY_CANDIDATES },
  { field: "types", candidates: TYPE_ENTRY_CANDIDATES },
  { field: "typings", candidates: TYPE_ENTRY_CANDIDATES },
  { field: "react-native", candidates: REACT_NATIVE_ENTRY_CANDIDATES },
] as const;

function missingFromPublished(field: string, path: string): string {
  return `${field} points to "${path}" which is not in the published files`;
}

function checkEntryField(
  published: PublishedFiles,
  pkg: JsonObject,
  field: string,
  candidates: readonly string[],
  issues: PreflightIssue[]
): void {
  const value = pkg[field];
  if (typeof value !== "string") return;
  if (candidates.some((candidate) => isPublishedFile(published, value + candidate))) return;
  issues.push({
    code: "MISSING_PATH",
    severity: "error",
    message: missingFromPublished(`"${field}"`, value),
  });
}

function checkPath(
  published: PublishedFiles,
  filePath: string,
  field: string,
  code: PreflightCode,
  issues: PreflightIssue[]
): void {
  if (isPublishedFile(published, filePath)) return;
  issues.push({
    code,
    severity: "error",
    message: missingFromPublished(`"${field}"`, filePath),
  });
}

/**
 * Node substitutes the matched subpath into a target containing `*`, and reads
 * a target ending in `/` as a directory prefix, so only the static directory in
 * front of it can be checked.
 */
function exportPathResolves(published: PublishedFiles, target: string): boolean {
  const star = target.indexOf("*");
  if (star !== -1) {
    const prefix = target.slice(0, star);
    return isPublishedDirectory(published, prefix.slice(0, prefix.lastIndexOf("/") + 1));
  }
  if (target.endsWith("/")) return isPublishedDirectory(published, target);
  return isPublishedFile(published, target);
}

/**
 * Node resolves a fallback array to its first valid target, a `./` path or a
 * condition map, and fails on a missing file rather than trying the next entry.
 * `null` marks a subpath as deliberately not exported.
 */
function checkExportValue(
  published: PublishedFiles,
  exportKey: string,
  label: string,
  value: unknown,
  code: PreflightCode,
  issues: PreflightIssue[]
): void {
  if (Array.isArray(value)) {
    const first: unknown = value.find(
      (entry: unknown) => isJsonObject(entry) || (typeof entry === "string" && entry.startsWith("./"))
    );
    checkExportValue(published, exportKey, label, first, code, issues);
  } else if (isJsonObject(value)) {
    checkExportsConditions(published, exportKey, value, issues);
  } else if (typeof value === "string" && value.startsWith(".") && !exportPathResolves(published, value)) {
    issues.push({
      code,
      severity: "error",
      message: missingFromPublished(label, value),
    });
  }
}

function checkExports(
  published: PublishedFiles,
  exports: JsonObject,
  issues: PreflightIssue[]
): void {
  for (const [key, value] of Object.entries(exports)) {
    checkExportValue(published, key, `exports["${key}"]`, value, "EXPORTS_PATH_MISSING", issues);
  }
}

function checkExportsConditions(
  published: PublishedFiles,
  exportKey: string,
  conditions: JsonObject,
  issues: PreflightIssue[]
): void {
  const keys = Object.keys(conditions);
  const typesIdx = keys.indexOf("types");
  const importIdx = keys.indexOf("import");
  const requireIdx = keys.indexOf("require");
  const defaultIdx = keys.indexOf("default");

  if (typesIdx !== -1) {
    const firstCodeIdx = Math.min(
      importIdx === -1 ? Infinity : importIdx,
      requireIdx === -1 ? Infinity : requireIdx,
      defaultIdx === -1 ? Infinity : defaultIdx
    );
    if (typesIdx > firstCodeIdx && firstCodeIdx !== Infinity) {
      issues.push({
        code: "TYPES_CONDITION_ORDER",
        severity: "warn",
        message: `exports["${exportKey}"].types should come before import/require/default for TypeScript to resolve it correctly`,
      });
    }
  }

  for (const [condition, value] of Object.entries(conditions)) {
    checkExportValue(
      published,
      exportKey,
      `exports["${exportKey}"].${condition}`,
      value,
      "EXPORTS_PATH_MISSING",
      issues
    );
  }
}
