import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { exists } from "./fs.js";

export type BundlerType = "vite" | "astro" | "nuxt" | "next" | "webpack" | "rspack" | "turbo" | "rollup" | null;

export interface BundlerInfo {
  type: BundlerType;
  configFile: string | null;
}

/** Config file patterns to check, in priority order */
const BUNDLER_CONFIGS: [BundlerType, string[]][] = [
  ["vite", ["vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"]],
  ["astro", ["astro.config.mjs", "astro.config.ts", "astro.config.js", "astro.config.mts"]],
  ["nuxt", ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs"]],
  ["next", ["next.config.js", "next.config.ts", "next.config.mjs"]],
  ["webpack", ["webpack.config.js", "webpack.config.ts", "webpack.config.mjs", "webpack.config.cjs", "webpack.config.mts", "webpack.config.cts"]],
  ["rspack", ["rspack.config.js", "rspack.config.ts", "rspack.config.mjs", "rspack.config.cjs", "rspack.config.mts", "rspack.config.cts"]],
  ["turbo", ["turbo.json"]],
  ["rollup", ["rollup.config.js", "rollup.config.ts", "rollup.config.mjs"]],
  ["vite", ["vitest.config.ts", "vitest.config.js", "vitest.config.mts", "vitest.config.mjs"]],
];

/**
 * Detect the bundler used in a project directory
 * by checking for config file presence.
 * Returns the first match in priority order.
 */
export async function detectBundler(projectDir: string): Promise<BundlerInfo> {
  for (const [type, configFiles] of BUNDLER_CONFIGS) {
    for (const configFile of configFiles) {
      const fullPath = join(projectDir, configFile);
      if (await exists(fullPath)) {
        return { type, configFile: fullPath };
      }
    }
  }
  return { type: null, configFile: null };
}

/**
 * Detect ALL bundlers present in a project directory.
 * A Next.js project may also have webpack caches, etc.
 * Checks all config files in parallel for speed.
 */
export async function detectAllBundlers(projectDir: string): Promise<BundlerInfo[]> {
  // Check all candidate config files in parallel
  const checks = BUNDLER_CONFIGS.flatMap(([type, configFiles]) =>
    configFiles.map(async (configFile) => ({
      type,
      configFile: join(projectDir, configFile),
      found: await exists(join(projectDir, configFile)),
    }))
  );
  const all = await Promise.all(checks);

  // De-duplicate: keep first match per bundler type
  const seen = new Set<BundlerType>();
  const results: BundlerInfo[] = [];
  for (const { type, configFile, found } of all) {
    if (found && !seen.has(type)) {
      seen.add(type);
      results.push({ type, configFile });
    }
  }
  return results;
}

export interface ManualPluginSetup {
  integration: "Vite" | "Webpack";
  configFile: string;
  configured: boolean;
  instructions: string;
}

const MANUAL_PLUGINS = new Map<BundlerType, { integration: ManualPluginSetup["integration"]; intro: string }>([
  ["astro", { integration: "Vite", intro: "Astro runs on Vite." }],
  ["nuxt", { integration: "Vite", intro: "Nuxt runs on Vite." }],
  ["webpack", { integration: "Webpack", intro: "Webpack caches node_modules by package version." }],
  ["rspack", { integration: "Webpack", intro: "rspack does not watch node_modules." }],
]);

function manualPluginLines(integration: ManualPluginSetup["integration"], config: string): string[] {
  if (integration === "Vite") return ['import knarr from "knarr/vite"', "vite: { plugins: [knarr()] }"];
  return [
    /\bmodule\.exports\b/.test(config)
      ? 'const { KnarrWebpackPlugin } = require("knarr/webpack")'
      : 'import { KnarrWebpackPlugin } from "knarr/webpack"',
    "plugins: [new KnarrWebpackPlugin()]",
  ];
}

export async function manualPluginSetup(
  { type, configFile }: BundlerInfo,
  installCommand: string,
): Promise<ManualPluginSetup | undefined> {
  const plugin = MANUAL_PLUGINS.get(type);
  if (!plugin || !configFile) return undefined;
  const { integration, intro } = plugin;
  const config = await readFile(configFile, "utf-8").catch(() => "");
  return {
    integration,
    configFile,
    configured: config.includes(integration === "Vite" ? "knarr/vite" : "knarr/webpack"),
    instructions: [
      `${intro} Add the Knarr plugin to ${basename(configFile)} by hand:`,
      ...manualPluginLines(integration, config).map((line) => `  ${line}`),
      `and install it: ${installCommand}`,
    ].join("\n"),
  };
}
