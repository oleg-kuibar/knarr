import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { consola } from "./console.js";
import { verbose } from "./logger.js";
import { objectField, parseJsonObject, stringField } from "./json.js";
import type { JsonObject } from "./json.js";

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
 * Checks entry points, exports, types, and bin paths exist on disk.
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

  const { root, pkg } = await resolvePublishTarget(packageDir, source);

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
    await checkEntryField(root, pkg, field, candidates, issues);
  }

  const exportsField = pkg["exports"];
  if (isJsonObject(exportsField)) {
    await checkExports(root, exportsField, issues);
  } else if (exportsField !== undefined) {
    await checkExportTarget(root, '"exports"', exportsField, "MISSING_PATH", issues);
  }

  const bin = pkg["bin"];
  if (typeof bin === "string") {
    await checkPath(root, bin, "bin", "BIN_PATH_MISSING", issues);
  } else if (isJsonObject(bin)) {
    for (const [name, binPath] of Object.entries(bin)) {
      if (typeof binPath === "string") {
        await checkPath(root, binPath, `bin.${name}`, "BIN_PATH_MISSING", issues);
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
): Promise<{ root: string; pkg: JsonObject }> {
  const directory = stringField(
    objectField(source, "publishConfig") ?? {},
    "directory"
  );
  if (directory === undefined) {
    return { root: packageDir, pkg: applyPublishConfigPaths(source) };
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
  return { root, pkg: applyPublishConfigPaths(nested ?? source) };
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath);
    return s.isFile();
  } catch {
    return false;
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const s = await stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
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

const ENTRY_FIELDS = [
  { field: "main", candidates: RUNTIME_ENTRY_CANDIDATES },
  { field: "module", candidates: RUNTIME_ENTRY_CANDIDATES },
  { field: "types", candidates: TYPE_ENTRY_CANDIDATES },
  { field: "typings", candidates: TYPE_ENTRY_CANDIDATES },
] as const;

async function checkEntryField(
  root: string,
  pkg: JsonObject,
  field: string,
  candidates: readonly string[],
  issues: PreflightIssue[]
): Promise<void> {
  const value = pkg[field];
  if (typeof value !== "string") return;
  for (const candidate of candidates) {
    if (await fileExists(resolve(root, value + candidate))) return;
  }
  issues.push({
    code: "MISSING_PATH",
    severity: "error",
    message: `"${field}" points to "${value}" which does not exist`,
  });
}

async function checkPath(
  root: string,
  filePath: string,
  field: string,
  code: PreflightCode,
  issues: PreflightIssue[]
): Promise<void> {
  if (await fileExists(resolve(root, filePath))) return;
  issues.push({
    code,
    severity: "error",
    message: `"${field}" points to "${filePath}" which does not exist`,
  });
}

/**
 * Node substitutes the matched subpath into a target containing `*`, and reads
 * a target ending in `/` as a directory prefix, so only the static directory in
 * front of it can be checked. A fallback array resolves when any one entry
 * does, and `null` marks a subpath as deliberately not exported.
 */
async function exportTargetResolves(root: string, target: unknown): Promise<boolean> {
  if (typeof target === "string") {
    if (!target.startsWith(".")) return true;
    const star = target.indexOf("*");
    if (star !== -1) {
      const prefix = target.slice(0, star);
      return directoryExists(resolve(root, prefix.slice(0, prefix.lastIndexOf("/") + 1)));
    }
    if (target.endsWith("/")) return directoryExists(resolve(root, target));
    return fileExists(resolve(root, target));
  }
  if (Array.isArray(target)) {
    for (const entry of target) {
      if (await exportTargetResolves(root, entry)) return true;
    }
    return false;
  }
  if (isJsonObject(target)) {
    for (const value of Object.values(target)) {
      if (await exportTargetResolves(root, value)) return true;
    }
    return false;
  }
  return true;
}

async function checkExportTarget(
  root: string,
  label: string,
  target: unknown,
  code: PreflightCode,
  issues: PreflightIssue[]
): Promise<void> {
  if (await exportTargetResolves(root, target)) return;
  const message = Array.isArray(target)
    ? `${label} lists ${target.map(describeTarget).join(", ")}, and none of them exist`
    : `${label} points to "${String(target)}" which does not exist`;
  issues.push({ code, severity: "error", message });
}

function describeTarget(target: unknown): string {
  return typeof target === "string" ? `"${target}"` : "a condition map";
}

async function checkExports(
  root: string,
  exports: JsonObject,
  issues: PreflightIssue[]
): Promise<void> {
  for (const [key, value] of Object.entries(exports)) {
    if (isJsonObject(value)) {
      await checkExportsConditions(root, key, value, issues);
    } else {
      await checkExportTarget(root, `exports["${key}"]`, value, "EXPORTS_PATH_MISSING", issues);
    }
  }
}

async function checkExportsConditions(
  root: string,
  exportKey: string,
  conditions: JsonObject,
  issues: PreflightIssue[]
): Promise<void> {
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
    if (isJsonObject(value)) {
      await checkExportsConditions(root, exportKey, value, issues);
    } else {
      await checkExportTarget(
        root,
        `exports["${exportKey}"].${condition}`,
        value,
        "EXPORTS_PATH_MISSING",
        issues
      );
    }
  }
}
