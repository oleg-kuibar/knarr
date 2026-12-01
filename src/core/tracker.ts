import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { consola } from "../utils/console.js";
import type {
  ConfigEdit,
  ConsumerState,
  ConsumersRegistry,
  LinkEntry,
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
import {
  CONSUMERS_REGISTRY_VERSION,
  parseConsumerState,
  parseConsumersRegistry,
} from "../utils/validators.js";
import { ownRecord, parseJson } from "../utils/json.js";

// ── Consumer State (.knarr/state.json in each consumer project) ──

/** Read the consumer state file, or return an empty state if not found */
export async function readConsumerState(
  consumerPath: string
): Promise<ConsumerState> {
  const { state } = await readConsumerStateSafe(consumerPath);
  return state;
}

/**
 * Read consumer state with reliability information.
 * Returns `reliable: true` when the state is trustworthy (valid file or ENOENT).
 * Returns `reliable: false` when the file exists but is corrupt/unreadable,
 * meaning the consumer might have links we can't see.
 */
export async function readConsumerStateSafe(
  consumerPath: string
): Promise<{ state: ConsumerState; reliable: boolean }> {
  const statePath = getConsumerStatePath(consumerPath);
  try {
    const content = await readFile(statePath, "utf-8");
    const parsed = parseConsumerState(parseJson(content));
    if (!parsed) {
      consola.warn(`Invalid consumer state in ${statePath}, using defaults`);
      return { state: { version: "1", links: ownRecord() }, reliable: false };
    }
    if (parsed.droppedLinks.length > 0) {
      const names = parsed.droppedLinks.map((name) => JSON.stringify(name)).join(", ");
      consola.warn(
        `Ignoring ${names} in ${statePath}: not a package name and version Knarr can resolve. ` +
        `Knarr refuses to write to this file until you remove them, so its other links still work.`
      );
      return { state: parsed.state, reliable: false };
    }
    return { state: parsed.state, reliable: true };
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      // No state file → no links, this is reliable
      return { state: { version: "1", links: ownRecord() }, reliable: true };
    }
    consola.warn(`Failed to read consumer state: ${err instanceof Error ? err.message : String(err)}`);
    return { state: { version: "1", links: ownRecord() }, reliable: false };
  }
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
    const { state, reliable } = await readConsumerStateSafe(consumerPath);
    if (!reliable) {
      throw new Error(
        `Consumer state in ${statePath} is corrupt — refusing to write to avoid destroying existing links. ` +
        `Delete .knarr/state.json and re-run 'knarr add' for each package.`
      );
    }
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
    const parsed = parseConsumersRegistry(parseJson(await readFile(regPath, "utf-8")));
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
