import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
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
  normalizePath,
  samePath,
} from "../utils/paths.js";
import { ensureDir, ensurePrivateDir, exists, atomicWriteFile, isNodeError } from "../utils/fs.js";
import { withFileLock } from "../utils/lockfile.js";
import { parseConsumerState, parseConsumersRegistry } from "../utils/validators.js";
import { isJsonObject, ownRecord, parseJson } from "../utils/json.js";

// ── Consumer State (.knarr/state.json in each consumer project) ──

/** Read the consumer state file, or return an empty state if not found */
export async function readConsumerState(
  consumerPath: string
): Promise<ConsumerState> {
  const { state } = await readConsumerStateSafe(consumerPath);
  return state;
}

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
export async function readConsumerStateSafe(
  consumerPath: string
): Promise<ConsumerStateRead> {
  const statePath = getConsumerStatePath(consumerPath);
  let content: string;
  try {
    content = await readFile(statePath, "utf-8");
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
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
  await withFileLock(statePath, async () => {
    const read = await readConsumerStateSafe(consumerPath);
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

/** Remove a link entry from the consumer state */
export async function removeLink(
  consumerPath: string,
  packageName: string
): Promise<void> {
  await updateConsumerState(consumerPath, (state) => {
    delete state.links[packageName];
  });
}

/** Get a specific link entry */
export async function getLink(
  consumerPath: string,
  packageName: string
): Promise<LinkEntry | null> {
  const state = await readConsumerState(consumerPath);
  return state.links[packageName] ?? null;
}

// ── Global Consumers Registry (~/.knarr/consumers.json) ──

/**
 * Read the global consumers registry with reliability information.
 * `reliable: false` means the file exists but is corrupt or unreadable, so
 * writing the returned (empty) registry back would drop registrations.
 */
export async function readConsumersRegistrySafe(): Promise<{
  registry: ConsumersRegistry;
  reliable: boolean;
}> {
  const regPath = getConsumersPath();
  try {
    const registry = parseConsumersRegistry(parseJson(await readFile(regPath, "utf-8")));
    if (!registry) {
      consola.warn(`Invalid consumers registry in ${regPath}, using empty registry`);
      return { registry: ownRecord(), reliable: false };
    }
    return { registry, reliable: true };
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return { registry: ownRecord<string[]>(), reliable: true };
    }
    consola.warn(`Failed to read consumers registry: ${err instanceof Error ? err.message : String(err)}`);
    return { registry: ownRecord<string[]>(), reliable: false };
  }
}

/** Read the global consumers registry */
export async function readConsumersRegistry(): Promise<ConsumersRegistry> {
  return (await readConsumersRegistrySafe()).registry;
}

export function corruptRegistryHint(): string {
  return `Fix or delete ${getConsumersPath()}, then re-run 'knarr add' in each consumer project.`;
}

export class CorruptRegistryError extends Error {
  constructor() {
    super(`Consumers registry ${getConsumersPath()} is corrupt; refusing to overwrite it. ${corruptRegistryHint()}`);
    this.name = "CorruptRegistryError";
  }
}

export function warnOnCorruptRegistry(err: unknown): void {
  if (!(err instanceof CorruptRegistryError)) throw err;
  consola.warn(`Consumers registry ${getConsumersPath()} is corrupt, so it was left unchanged. ${corruptRegistryHint()}`);
}

async function readConsumersRegistryForWrite(): Promise<ConsumersRegistry> {
  const { registry, reliable } = await readConsumersRegistrySafe();
  if (!reliable) throw new CorruptRegistryError();
  return registry;
}

/** Write the global consumers registry */
async function writeConsumersRegistry(
  registry: ConsumersRegistry
): Promise<void> {
  const regPath = getConsumersPath();
  await ensurePrivateDir(dirname(getConsumersPath()));
  await atomicWriteFile(regPath, JSON.stringify(registry, null, 2));
}

/** Register a consumer for a package */
export async function registerConsumer(
  packageName: string,
  consumerPath: string
): Promise<void> {
  const regPath = getConsumersPath();
  await withFileLock(regPath, async () => {
    const registry = await readConsumersRegistryForWrite();
    if (!registry[packageName]) {
      registry[packageName] = [];
    }
    const normalized = normalizePath(consumerPath);
    if (!registry[packageName].some((p) => samePath(p, normalized))) {
      registry[packageName].push(normalized);
    }
    await writeConsumersRegistry(registry);
  });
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
  removedConsumers: number;
  removedPackages: number;
  removedMissingLinks: number;
  skippedUnreliableConsumers: number;
}> {
  const regPath = getConsumersPath();
  let removedConsumers = 0;
  let removedPackages = 0;
  let removedMissingLinks = 0;
  let skippedUnreliableConsumers = 0;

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
            const { state, reliable } = await readConsumerStateSafe(consumerPath);
            if (!reliable) {
              skippedUnreliableConsumers++;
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
      removedConsumers += consumers.length - validConsumers.length;
      removedMissingLinks += results.filter((r) => r.reason === "missing-link").length;
      if (validConsumers.length > 0) {
        updated[pkgName] = validConsumers;
      } else {
        removedPackages++;
      }
    }

    await writeConsumersRegistry(updated);
  });

  return {
    removedConsumers,
    removedPackages,
    removedMissingLinks,
    skippedUnreliableConsumers,
  };
}
