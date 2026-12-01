/** Metadata stored alongside each package in the Knarr store */
export interface KnarrMeta {
  schemaVersion?: number;
  contentHash: string;
  publishedAt: string;
  sourcePath: string;
  /** 8-char hex ID derived from content hash. Missing in pre-buildId store entries. */
  buildId?: string;
  /** When this build stopped being live. Set on history entries only. */
  replacedAt?: string;
}

/** A store entry representing a published package */
export interface StoreEntry {
  name: string;
  version: string;
  packageDir: string; // path to package/ dir in store
  meta: KnarrMeta;
}

/** A consumer-config entry Knarr wrote when linking, and undoes when removing */
export type ConfigEdit = "transpilePackages" | "tailwindSource";

/** Tracks a single linked package in a consumer project */
export interface LinkEntry {
  version: string;
  contentHash: string;
  linkedAt: string;
  sourcePath: string;
  backupExists: boolean;
  packageManager: PackageManager;
  /** 8-char hex ID. Missing in pre-buildId state files. */
  buildId?: string;
  /** Whether the injected copy carries the `.knarr-injected` marker. Unset on links made by 1.0.0-canary.2 and earlier. */
  marked?: boolean;
  /** Consumer-config entries Knarr added for this link, the only ones `knarr remove` takes back. Unset on links made by 1.0.0-canary.3 and earlier. */
  configEdits?: ConfigEdit[];
}

declare const nullPrototype: unique symbol;

/**
 * A map keyed by untrusted strings (package names, catalog names). It has no
 * prototype, so keys such as `constructor` or `__proto__` are plain data.
 * A `{}` literal does not type-check as one; create it with `ownRecord()`
 * from `src/utils/json.ts`.
 */
export type OwnRecord<V> = { [key: string]: V } & { readonly [nullPrototype]: true };

/** Consumer project state file (.knarr/state.json) */
export interface ConsumerState {
  version: "1";
  packageManager?: PackageManager;
  role?: "consumer" | "library";
  links: OwnRecord<LinkEntry>;
}

/**
 * Why `.knarr/state.json` cannot be trusted to list a project's links:
 * `corrupt` is not valid JSON or not a valid state file, `newer-version`
 * declares a schema version this Knarr does not understand, `dropped-links`
 * holds entries that are not a resolvable package name and version, and
 * `unreadable` failed to read for any other reason.
 */
export type UnreliableStateReason =
  | "corrupt"
  | "newer-version"
  | "dropped-links"
  | "unreadable";

/**
 * A read of `.knarr/state.json`. When `reliable` is false, `state` does not
 * list every link the project has, so a command must not report success from it.
 */
export type ConsumerStateRead =
  | { state: ConsumerState; reliable: true }
  | { state: ConsumerState; reliable: false; reason: UnreliableStateReason };

/** Global consumers registry (~/.knarr/consumers.json): package name → consumer project paths */
export type ConsumersRegistry = OwnRecord<string[]>;

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** A historical build stored in the store's history directory */
export interface HistoryEntry {
  buildId: string;
  contentHash: string;
  publishedAt: string;
  /** When this build stopped being live. History is ordered by this, newest first. */
  replacedAt: string;
  sourcePath: string;
  /** Path to the history entry's package directory */
  packageDir: string;
}

/** Options for the watch mode */
export interface WatchOptions {
  /** Glob patterns to watch (default: src, lib, dist) */
  patterns?: string[];
  /** Build command to run before publishing */
  buildCmd?: string;
  /** Debounce delay in ms (default: 500) */
  debounce?: number;
  /** Minimum time between builds in ms (default: 500) */
  cooldown?: number;
  /** Ring terminal bell on push success/failure */
  notify?: boolean;
  /** Prefix for log lines, e.g. the package name when several watchers run (dev --all) */
  label?: string;
  /** Enable awaitWriteFinish for large/slow writes (auto-enabled when no buildCmd) */
  awaitWriteFinish?:
    | boolean
    | { stabilityThreshold: number; pollInterval: number };
}

/** Package.json fields we care about */
export interface PackageJson {
  name: string;
  version: string;
  files?: string[];
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  main?: string;
  module?: string;
  exports?: unknown;
  type?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  types?: string;
  typings?: string;
  browser?: string | Record<string, string>;
  /** Corepack packageManager field, e.g. "pnpm@9.0.0" */
  packageManager?: string;
  publishConfig?: {
    main?: string;
    module?: string;
    exports?: unknown;
    types?: string;
    typings?: string;
    browser?: string | Record<string, string>;
    bin?: string | Record<string, string>;
    directory?: string;
  };
}
