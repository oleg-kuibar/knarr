export { publish } from "./core/publisher.js";
export type { PublishOptions, PublishResult } from "./core/publisher.js";
export { inject, backupExisting, removeInjected, checkMissingDeps } from "./core/injector.js";
export type { InjectResult, InjectOptions } from "./core/injector.js";
export { getStoreEntry, findStoreEntry, listStoreEntries } from "./core/store.js";
export { readConsumerState, readConsumerStateSafe, addLink, removeLink, getLink, getConsumers, registerConsumer, unregisterConsumer, cleanStaleConsumers } from "./core/tracker.js";
export { doPush } from "./core/push-engine.js";
export type { PushOptions, PushSummary, PushConsumerResult } from "./core/push-engine.js";
export { doPushAll } from "./core/batch-push.js";
export type { PushAllOptions } from "./core/batch-push.js";
export { listHistory, getHistoryEntry, restoreHistoryEntry, resolveHistoryLimit } from "./core/history.js";
export { startWatcher, runBuildCommand } from "./core/watcher.js";
export { detectPackageManager, detectPackageManagerInfo } from "./utils/pm-detect.js";
export type {
  PackageManagerDetection,
  PackageManagerDetectionSource,
} from "./utils/pm-detect.js";
export { loadKnarrConfig } from "./utils/config.js";
export type { KnarrConfig } from "./utils/config.js";
export { topoSort, CycleError } from "./utils/topo-sort.js";
export { buildWorkspaceGraph, buildReverseAdjacency } from "./utils/workspace.js";
export type { WorkspacePackage, WorkspaceGraph } from "./utils/workspace.js";
export { runPreflightChecks } from "./utils/preflight.js";
export type { PreflightIssue, PreflightSeverity } from "./utils/preflight.js";
export type {
  ConfigEdit,
  ConsumerState,
  HistoryEntry,
  KnarrMeta,
  LinkEntry,
  OwnRecord,
  PackageJson,
  PackageManager,
  StoreEntry,
  WatchOptions,
} from "./types.js";
