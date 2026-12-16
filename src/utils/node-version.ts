/**
 * Node.js versions Knarr supports. Keep in sync with package.json#engines.node,
 * which must be at least as narrow as every bundled dependency's engines.node
 * (npm-packlist 11 and ignore-walk 9 set this range).
 */
export const SUPPORTED_NODE_RANGE = "^22.22.2 || ^24.15.0 || >=26.0.0";

/** Human-readable form of SUPPORTED_NODE_RANGE for messages and docs. */
export const SUPPORTED_NODE_DESCRIPTION = "22.22.2+, 24.15+, or 26+";

/** Whether a Node.js version string (`process.versions.node`, no leading `v`) is in SUPPORTED_NODE_RANGE. */
export function isSupportedNodeVersion(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((n) => parseInt(n, 10) || 0);
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 2);
  if (major === 24) return minor >= 15;
  return major >= 26;
}
