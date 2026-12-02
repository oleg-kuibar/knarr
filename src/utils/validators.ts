import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { consola } from "./console.js";
import {
  isJsonObject,
  objectField,
  ownRecord,
  parseJsonObject,
  stringRecordField,
  type JsonObject,
} from "./json.js";
import type {
  ConfigEdit,
  ConsumerState,
  KnarrMeta,
  ConsumersRegistry,
  LinkEntry,
} from "../types.js";

const PACKAGE_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// Matches control characters so names containing them can be rejected.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;

/**
 * Validate an npm package name before using it in store/node_modules paths.
 * This intentionally mirrors npm's modern lowercase package-name shape and
 * rejects path separators/traversal segments before any filesystem mutation.
 */
export function validatePackageName(name: string): void {
  if (
    !name ||
    name.length > 214 ||
    CONTROL_CHARS_RE.test(name) ||
    name.includes("\\") ||
    name.includes("//") ||
    name.split("/").some((part) => part === "." || part === "..") ||
    !PACKAGE_NAME_RE.test(name)
  ) {
    throw new Error(`Invalid package name "${name}"`);
  }
}

/** Validate a package.json version string before it becomes part of a path. */
export function validatePackageVersion(version: string): void {
  if (
    !version ||
    CONTROL_CHARS_RE.test(version) ||
    version.includes("/") ||
    version.includes("\\") ||
    version.includes("..") ||
    !SEMVER_RE.test(version)
  ) {
    throw new Error(`Invalid package version "${version}"`);
  }
}

const REGISTRY_RANGE_RE = /^[0-9A-Za-z^~<>=*][0-9A-Za-z.+\-^~<>=*| ]{0,255}$/;

export function isRegistryRange(range: string): boolean {
  return REGISTRY_RANGE_RE.test(range);
}

export function validatePackageIdentity(name: string, version: string): void {
  validatePackageName(name);
  validatePackageVersion(version);
}

const BUILD_ID_RE = /^[a-f0-9]{8,64}$/i;

/** Check whether a string is a build id, the only valid name for a history entry directory. */
export function isBuildId(value: string): boolean {
  return BUILD_ID_RE.test(value);
}

/** Check if a value is valid Knarr metadata. */
export function isKnarrMeta(value: unknown): value is KnarrMeta {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.contentHash === "string" &&
    typeof v.publishedAt === "string" &&
    typeof v.sourcePath === "string" &&
    (v.buildId === undefined || typeof v.buildId === "string") &&
    (v.activatedAt === undefined || typeof v.activatedAt === "string") &&
    (v.replacedAt === undefined || typeof v.replacedAt === "string") &&
    (v.schemaVersion === undefined || typeof v.schemaVersion === "number")
  );
}

/** Check if a value is a valid LinkEntry */
export function isLinkEntry(value: unknown): value is LinkEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.version === "string" &&
    typeof v.contentHash === "string" &&
    typeof v.linkedAt === "string" &&
    typeof v.sourcePath === "string" &&
    typeof v.backupExists === "boolean" &&
    typeof v.packageManager === "string" &&
    ["npm", "pnpm", "yarn", "bun"].includes(v.packageManager) &&
    (v.buildId === undefined || typeof v.buildId === "string") &&
    (v.marked === undefined || typeof v.marked === "boolean") &&
    isConfigEdits(v.configEdits)
  );
}

function isConfigEdits(value: unknown): value is ConfigEdit[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((edit) => typeof edit === "string"))
  );
}

export function isValidPackageIdentity(name: string, version: string): boolean {
  try {
    validatePackageIdentity(name, version);
    return true;
  } catch {
    return false;
  }
}

export interface ParsedConsumerState {
  state: ConsumerState;
  droppedLinks: string[];
}

export function parseConsumerState(value: unknown): ParsedConsumerState | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== "1") return null;
  if (typeof v.links !== "object" || v.links === null) return null;
  const links = ownRecord<LinkEntry>();
  const droppedLinks: string[] = [];
  for (const [name, entry] of Object.entries(v.links)) {
    if (!isLinkEntry(entry)) return null;
    if (!isValidPackageIdentity(name, entry.version)) {
      droppedLinks.push(name);
      continue;
    }
    links[name] = entry;
  }
  return { state: { ...(v as Omit<ConsumerState, "links">), links }, droppedLinks };
}

/**
 * Warn if the store version doesn't match the consumer's declared dependency range.
 * Uses a lightweight major-version check to avoid adding a semver dependency.
 */
export async function warnVersionMismatch(
  consumerPath: string,
  packageName: string,
  storeVersion: string,
): Promise<void> {
  try {
    const raw = await readFile(join(consumerPath, "package.json"), "utf-8");
    const pkg = parseJsonObject(raw, "package.json");
    const declared =
      stringRecordField(pkg, "dependencies")[packageName] ??
      stringRecordField(pkg, "devDependencies")[packageName] ??
      stringRecordField(pkg, "peerDependencies")[packageName];
    if (!declared) return;

    // Skip workspace/catalog protocols and wildcards
    if (/^(workspace:|catalog:|\*)/.test(declared)) return;

    // Extract the version part from the range (strip ^, ~, >=, etc.)
    const match = declared.match(/(\d+)\.\d+\.\d+/);
    if (!match?.[1]) return;

    const declaredMajor = parseInt(match[1], 10);
    const storeMajor = parseInt(storeVersion.split(".")[0] ?? "", 10);

    if (declaredMajor !== storeMajor) {
      consola.warn(
        `Version mismatch: store has ${packageName}@${storeVersion} but your package.json declares "${declared}". Consider updating your dependency range.`
      );
    }
  } catch {
    // Non-critical — silently skip if package.json can't be read
  }
}

export const CONSUMERS_REGISTRY_VERSION = "1";

export type ParsedConsumersRegistry =
  | { status: "ok"; registry: ConsumersRegistry }
  | { status: "corrupt" }
  | { status: "unsupported-version"; version: string };

function parsePackageNameToPaths(value: JsonObject): ParsedConsumersRegistry {
  const registry = ownRecord<string[]>();
  for (const [name, consumers] of Object.entries(value)) {
    if (!Array.isArray(consumers) || !consumers.every((item) => typeof item === "string")) {
      return { status: "corrupt" };
    }
    registry[name] = consumers;
  }
  return { status: "ok", registry };
}

export function parseConsumersRegistry(value: unknown): ParsedConsumersRegistry {
  if (!isJsonObject(value)) return { status: "corrupt" };
  const declaredVersion = value["version"];
  const isLegacyFlatForm = typeof declaredVersion !== "string";
  if (isLegacyFlatForm) return parsePackageNameToPaths(value);
  if (declaredVersion !== CONSUMERS_REGISTRY_VERSION) {
    return { status: "unsupported-version", version: declaredVersion };
  }
  const consumers = objectField(value, "consumers");
  if (!consumers) return { status: "corrupt" };
  return parsePackageNameToPaths(consumers);
}
