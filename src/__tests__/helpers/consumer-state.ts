import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export function consumerStatePath(root: string): string {
  return join(root, ".knarr", "state.json");
}

export function consumerStateJson(names: string[], contentHash = "a1b2c3d4"): string {
  return JSON.stringify({
    version: "1",
    links: Object.fromEntries(
      names.map((name) => [
        name,
        {
          version: "1.0.0",
          contentHash,
          linkedAt: "2026-01-01T00:00:00.000Z",
          sourcePath: `/source/${name}`,
          backupExists: false,
          packageManager: "npm",
        },
      ]),
    ),
  });
}

export async function writeConsumerState(
  consumerRoot: string,
  names: string[],
  contentHash?: string,
): Promise<void> {
  const file = consumerStatePath(consumerRoot);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, consumerStateJson(names, contentHash));
}
