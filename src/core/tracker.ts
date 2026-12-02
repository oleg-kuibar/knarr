import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { consola } from "../utils/console.js";
import type {
  ConfigEdit,
  ConsumerState,
  ConsumerStateRead,
  ConsumersRegistry,
  LinkEntry,
  UnreliableStateReason,
} from "../types.js";
import {
  getConsumersPath,
  getConsumerStatePath,
  getConsumerKnarrDir,
  getKnarrHome,
  normalizePath,
  samePath,
} from "../utils/paths.js";
import { assertInsideProject, ensureDir, ensurePrivateDir, exists, atomicWriteFile, isNodeError } from "../utils/fs.js";
import { withFileLock } from "../utils/lockfile.js";
import { isDryRun } from "../utils/logger.js";
import { findInstallRoot } from "../utils/workspace.js";
import {
  CONSUMERS_REGISTRY_VERSION,
  parseConsumerState,
  parseConsumersRegistry,
  validatePackageIdentity,
  validatePackageName,
} from "../utils/validators.js";
import { isJsonObject, ownRecord, parseJson, parseJsonObject } from "../utils/json.js";

// ── Consumer State (.knarr/state.json in each consumer project) ──

function emptyConsumerState(): ConsumerState {
  return { version: "1", links: ownRecord() };
}

function declaresNewerStateVersion(value: unknown): boolean {
  return isJsonObject(value) && typeof value.version === "string" && value.version !== "1";
}

/**
 * The error a command prints when it cannot trust `.knarr/state.json`.
 * Pair it with `errorWithSuggestion()`, whose table holds the recovery step
 * for each wording here.
 */
export function unreliableStateMessage(
  consumerPath: string,
  reason: UnreliableStateReason
): string {
  const statePath = getConsumerStatePath(consumerPath);
  switch (reason) {
    case "corrupt":
      return `Cannot tell which packages this project has linked: ${statePath} is corrupt.`;
    case "newer-version":
      return `Cannot tell which packages this project has linked: ${statePath} was written by a newer version of Knarr.`;
    case "dropped-links":
      return `Cannot tell which packages this project has linked: ${statePath} holds entries Knarr cannot use.`;
    case "unreadable":
      return `Cannot tell which packages this project has linked: ${statePath} could not be read.`;
  }
}

/**
 * Read consumer state, saying whether it lists every link the project has.
 * A valid file or a missing one is `reliable: true`. Anything else carries the
 * `reason`, because the returned `state` then hides links a command must not
 * report success without.
 */
export async function readConsumerState(
  consumerPath: string
): Promise<ConsumerStateRead> {
  const statePath = getConsumerStatePath(consumerPath);
  let content: string;
  try {
    content = await readFile(statePath, "utf-8");
  } catch (err) {
    if (isNodeError(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return { state: emptyConsumerState(), reliable: true };
    }
    consola.warn(`Failed to read consumer state: ${err instanceof Error ? err.message : String(err)}`);
    return { state: emptyConsumerState(), reliable: false, reason: "unreadable" };
  }

  let value: unknown;
  try {
    value = parseJson(content);
  } catch (err) {
    consola.warn(`Invalid JSON in ${statePath}: ${err instanceof Error ? err.message : String(err)}`);
    return { state: emptyConsumerState(), reliable: false, reason: "corrupt" };
  }

  const parsed = parseConsumerState(value);
  if (!parsed) {
    const reason = declaresNewerStateVersion(value) ? "newer-version" : "corrupt";
    consola.warn(unreliableStateMessage(consumerPath, reason));
    return { state: emptyConsumerState(), reliable: false, reason };
  }
  if (parsed.droppedLinks.length > 0) {
    const names = parsed.droppedLinks.map((name) => JSON.stringify(name)).join(", ");
    consola.warn(
      `Ignoring ${names} in ${statePath}: not a package name and version Knarr can resolve.`
    );
    return { state: parsed.state, reliable: false, reason: "dropped-links" };
  }
  return { state: parsed.state, reliable: true };
}

async function writeConsumerState(
  consumerPath: string,
  state: ConsumerState
): Promise<void> {
  await ensureDir(getConsumerKnarrDir(consumerPath));
  const statePath = getConsumerStatePath(consumerPath);
  await atomicWriteFile(statePath, JSON.stringify(state, null, 2));
}

/**
 * Read, change, and write `.knarr/state.json` under its file lock.
 * Creates the file when it is missing, skips the write when `mutate` changes nothing,
 * and throws instead of overwriting a corrupt file, which may hold links we can't read.
 */
export async function updateConsumerState(
  consumerPath: string,
  mutate: (state: ConsumerState) => void
): Promise<void> {
  const statePath = getConsumerStatePath(consumerPath);
  await assertInsideProject(consumerPath, getConsumerKnarrDir(consumerPath));
  await withFileLock(statePath, async () => {
    const read = await readConsumerState(consumerPath);
    if (!read.reliable) {
      throw new Error(
        `${unreliableStateMessage(consumerPath, read.reason)} ` +
        `Refusing to write to it, which would destroy links Knarr cannot see.`
      );
    }
    const { state } = read;
    const before = JSON.stringify(state);
    mutate(state);
    if (JSON.stringify(state) === before && (await exists(statePath))) return;
    await writeConsumerState(consumerPath, state);
  });
}

/** Add or update a link entry in the consumer state */
export async function addLink(
  consumerPath: string,
  packageName: string,
  entry: LinkEntry
): Promise<void> {
  validatePackageIdentity(packageName, entry.version);
  await updateConsumerState(consumerPath, (state) => {
    state.links[packageName] = entry;
  });
}

/** Record that Knarr added a consumer-config entry for an existing link */
export async function recordConfigEdit(
  consumerPath: string,
  packageName: string,
  edit: ConfigEdit
): Promise<void> {
  await updateConsumerState(consumerPath, (state) => {
    const link = state.links[packageName];
    if (!link) return;
    link.configEdits = [...new Set([...(link.configEdits ?? []), edit])];
  });
}

const LINK_LOCK_WAIT_MS = 10 * 60_000;

/**
 * Run `fn` while holding the lock on one package's links in a project or, because the
 * members can share the installed copy, in its whole workspace. `fn` gets the consumer
 * state read under that lock. Every command that writes the link
 * (push, add/use, update, restore, remove) takes it, so they never interleave on
 * the package's target or its state entry, and each acts on the link as it is
 * after the others finished.
 * Locks are always taken in this order: this link lock, then `state.json`
 * (`updateConsumerState`), then the consumers registry. Never call this while
 * holding either of the other two.
 */
export async function withLinkLock<T>(
  consumerPath: string,
  packageName: string,
  fn: (read: ConsumerStateRead) => Promise<T>
): Promise<T> {
  await assertInsideProject(consumerPath, getConsumerKnarrDir(consumerPath));
  const installRoot = await realpath(await findInstallRoot(consumerPath));
  const lockId = createHash("sha256").update(`${installRoot}\0${packageName}`).digest("hex");
  const lockPath = join(getKnarrHome(), "locks", lockId);
  if (!isDryRun()) await ensurePrivateDir(dirname(lockPath));
  return withFileLock(lockPath, async () => fn(await readConsumerState(consumerPath)), { waitMs: LINK_LOCK_WAIT_MS });
}

/** Remove a link entry from the consumer state */
export async function removeLink(
  consumerPath: string,
  packageName: string
): Promise<void> {
  await updateConsumerState(consumerPath, (state) => {
    delete state.links[packageName];
  });
}

// ── Global Consumers Registry (~/.knarr/consumers.json) ──

export interface RegistryProblem {
  message: string;
  hint: string;
}

function corruptRegistryProblem(): RegistryProblem {
  const regPath = getConsumersPath();
  return {
    message: `Consumers registry ${regPath} is corrupt or unreadable.`,
    hint: `Fix or delete ${regPath}, then re-run 'knarr add' in each consumer project.`,
  };
}

function unsupportedRegistryProblem(version: string): RegistryProblem {
  const regPath = getConsumersPath();
  return {
    message: `Consumers registry ${regPath} has format version ${JSON.stringify(version)}, which a newer version of Knarr wrote.`,
    hint: `Upgrade Knarr, or delete ${regPath} and re-run 'knarr add' in each consumer project.`,
  };
}

/**
 * Read the global consumers registry, in the current `{ version, consumers }`
 * form or the flat form Knarr wrote before 1.0.
 * A non-null `problem` means the file exists but cannot be read, so writing the
 * returned (empty) registry back would drop registrations.
 */
export async function readConsumersRegistrySafe(): Promise<{
  registry: ConsumersRegistry;
  problem: RegistryProblem | null;
}> {
  const regPath = getConsumersPath();
  try {
    const parsed = parseConsumersRegistry(parseJsonObject(await readFile(regPath, "utf-8"), regPath));
    if (parsed.status === "unsupported-version") {
      const problem = unsupportedRegistryProblem(parsed.version);
      consola.warn(`${problem.message} ${problem.hint}`);
      return { registry: ownRecord<string[]>(), problem };
    }
    if (parsed.status === "corrupt") {
      consola.warn(`Invalid consumers registry in ${regPath}, using empty registry`);
      return { registry: ownRecord<string[]>(), problem: corruptRegistryProblem() };
    }
    return { registry: parsed.registry, problem: null };
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return { registry: ownRecord<string[]>(), problem: null };
    }
    consola.warn(`Failed to read consumers registry: ${err instanceof Error ? err.message : String(err)}`);
    return { registry: ownRecord<string[]>(), problem: corruptRegistryProblem() };
  }
}

/** Read the global consumers registry */
export async function readConsumersRegistry(): Promise<ConsumersRegistry> {
  return (await readConsumersRegistrySafe()).registry;
}

export class RegistryWriteRefusedError extends Error {
  readonly problem: RegistryProblem;

  constructor(problem: RegistryProblem) {
    super(`${problem.message} Refusing to overwrite it. ${problem.hint}`);
    this.name = "RegistryWriteRefusedError";
    this.problem = problem;
  }
}

export function warnOnRefusedRegistryWrite(err: unknown): void {
  if (!(err instanceof RegistryWriteRefusedError)) throw err;
  consola.warn(`${err.problem.message} It was left unchanged. ${err.problem.hint}`);
}

async function readConsumersRegistryForWrite(): Promise<ConsumersRegistry> {
  const { registry, problem } = await readConsumersRegistrySafe();
  if (problem) throw new RegistryWriteRefusedError(problem);
  return registry;
}

/** Write the global consumers registry */
async function writeConsumersRegistry(
  registry: ConsumersRegistry
): Promise<void> {
  const regPath = getConsumersPath();
  await ensurePrivateDir(dirname(regPath));
  const file = { version: CONSUMERS_REGISTRY_VERSION, consumers: registry };
  await atomicWriteFile(regPath, JSON.stringify(file, null, 2));
}

/** Register a consumer for a package */
export async function registerConsumer(
  packageName: string,
  consumerPath: string
): Promise<void> {
  validatePackageName(packageName);
  const regPath = getConsumersPath();
  const normalized = normalizePath(consumerPath);
  if (await isRegistered(packageName, normalized)) return;
  await withFileLock(regPath, async () => {
    const registry = await readConsumersRegistryForWrite();
    const consumers = registry[packageName] ?? [];
    if (consumers.some((p) => samePath(p, normalized))) return;
    registry[packageName] = [...consumers, normalized];
    await writeConsumersRegistry(registry);
  });
}

async function isRegistered(packageName: string, normalizedPath: string): Promise<boolean> {
  const parsed = await readFile(getConsumersPath(), "utf-8")
    .then((content) => parseConsumersRegistry(parseJson(content)))
    .catch(() => null);
  if (parsed === null || !("registry" in parsed)) return false;
  return (parsed.registry[packageName] ?? []).some((p) => samePath(p, normalizedPath));
}

export async function registerLinkedConsumer(packageName: string, consumerPath: string): Promise<void> {
  try {
    await registerConsumer(packageName, consumerPath);
  } catch (err) {
    consola.warn(
      `Could not register this project for pushes of ${packageName}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Unregister a consumer for a package */
export async function unregisterConsumer(
  packageName: string,
  consumerPath: string
): Promise<void> {
  const regPath = getConsumersPath();
  await withFileLock(regPath, async () => {
    const registry = await readConsumersRegistryForWrite();
    if (!registry[packageName]) return;
    const normalized = normalizePath(consumerPath);
    registry[packageName] = registry[packageName].filter(
      (p) => !samePath(p, normalized)
    );
    if (registry[packageName].length === 0) {
      delete registry[packageName];
    }
    await writeConsumersRegistry(registry);
  });
}

/** Get all consumers for a package */
export async function getConsumers(packageName: string): Promise<string[]> {
  const registry = await readConsumersRegistry();
  return registry[packageName] ?? [];
}

/**
 * Clean stale consumers — remove registrations for directories that no longer exist.
 * Returns the number of stale entries removed.
 */
export async function cleanStaleConsumers(
  options: { removeMissingLinks?: boolean } = {}
): Promise<{
  removedConsumerCount: number;
  removedPackageCount: number;
  removedMissingLinkCount: number;
  skippedUnreliableConsumerCount: number;
}> {
  const regPath = getConsumersPath();
  let removedConsumerCount = 0;
  let removedPackageCount = 0;
  let removedMissingLinkCount = 0;
  let skippedUnreliableConsumerCount = 0;

  await withFileLock(regPath, async () => {
    const registry = await readConsumersRegistryForWrite();
    const updated = ownRecord<string[]>();

    for (const [pkgName, consumers] of Object.entries(registry)) {
      const results = await Promise.all(
        consumers.map(async (consumerPath) => {
          if (!(await exists(consumerPath))) {
            return { consumerPath, valid: false, reason: "missing-dir" as const };
          }

          if (options.removeMissingLinks) {
            const { state, reliable } = await readConsumerState(consumerPath);
            if (!reliable) {
              skippedUnreliableConsumerCount++;
              return { consumerPath, valid: true, reason: "unreliable-state" as const };
            }
            if (!state.links[pkgName]) {
              return { consumerPath, valid: false, reason: "missing-link" as const };
            }
          }

          return { consumerPath, valid: true, reason: null };
        })
      );
      const validConsumers = results
        .filter((r) => r.valid)
        .map((r) => r.consumerPath);
      removedConsumerCount += consumers.length - validConsumers.length;
      removedMissingLinkCount += results.filter((r) => r.reason === "missing-link").length;
      if (validConsumers.length > 0) {
        updated[pkgName] = validConsumers;
      } else {
        removedPackageCount++;
      }
    }

    await writeConsumersRegistry(updated);
  });

  return {
    removedConsumerCount,
    removedPackageCount,
    removedMissingLinkCount,
    skippedUnreliableConsumerCount,
  };
}
