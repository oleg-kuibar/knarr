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

  await checkField(root, pkg, "main", "MISSING_PATH", issues);
  await checkField(root, pkg, "module", "MISSING_PATH", issues);
  if (typeof pkg["types"] === "string") {
    await checkField(root, pkg, "types", "MISSING_PATH", issues);
  } else {
    await checkField(root, pkg, "typings", "MISSING_PATH", issues);
  }

  const exportsField = pkg["exports"];
  if (typeof exportsField === "string") {
    await checkPath(root, exportsField, "exports", "MISSING_PATH", issues);
  } else if (exportsField && typeof exportsField === "object") {
    await checkExports(root, exportsField as JsonObject, issues);
  }

  const bin = pkg["bin"];
  if (typeof bin === "string") {
    await checkPath(root, bin, "bin", "BIN_PATH_MISSING", issues);
  } else if (bin && typeof bin === "object") {
    for (const [name, binPath] of Object.entries(bin as JsonObject)) {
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

async function checkField(
  root: string,
  pkg: JsonObject,
  field: string,
  code: PreflightCode,
  issues: PreflightIssue[]
): Promise<void> {
  const value = pkg[field];
  if (typeof value === "string") {
    await checkPath(root, value, field, code, issues);
  }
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

async function checkExports(
  root: string,
  exports: JsonObject,
  issues: PreflightIssue[]
): Promise<void> {
  for (const [key, value] of Object.entries(exports)) {
    if (typeof value === "string") {
      if (value.startsWith(".") && !(await fileExists(resolve(root, value)))) {
        issues.push({
          code: "EXPORTS_PATH_MISSING",
          severity: "error",
          message: `exports["${key}"] points to "${value}" which does not exist`,
        });
      }
    } else if (value && typeof value === "object") {
      await checkExportsConditions(root, key, value as JsonObject, issues);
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
    if (typeof value === "string" && value.startsWith(".")) {
      if (!(await fileExists(resolve(root, value)))) {
        issues.push({
          code: "EXPORTS_PATH_MISSING",
          severity: "error",
          message: `exports["${exportKey}"].${condition} points to "${value}" which does not exist`,
        });
      }
    } else if (value && typeof value === "object") {
      await checkExportsConditions(root, exportKey, value as JsonObject, issues);
    }
  }
}
