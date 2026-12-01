import { readFile } from "node:fs/promises";
import { atomicWriteFile } from "./fs.js";
import {
  entryTextEnd,
  entryTextStart,
  findConfigObject,
  findTopLevelArray,
  parseArrayEntries,
  type ConfigObject,
} from "./js-config.js";
import { scanJs, type SourceScan } from "./source-scan.js";

/**
 * Detect the indentation style used in a file.
 */
function detectIndent(content: string): string {
  const match = content.match(/^([ \t]+)\S/m);
  return match?.[1] || "  ";
}

/**
 * Check if the content already has the knarr Vite plugin configured.
 */
function hasKnarrPlugin(content: string): boolean {
  return (
    content.includes("knarr/vite") ||
    content.includes("vite-plugin-knarr")
  );
}

export async function hasKnarrVitePlugin(
  configPath: string
): Promise<{ configured: boolean; error?: string }> {
  try {
    const content = await readFile(configPath, "utf-8");
    return { configured: hasKnarrPlugin(content) };
  } catch {
    return { configured: false, error: "could not read config file" };
  }
}

function startsWithCode(entry: string, prefix: string): boolean {
  const start = entryTextStart(entry);
  return start !== -1 && entry.startsWith(prefix, start);
}

function formatPlugins(entries: string[], indent: string): string {
  const [only] = entries;
  if (only === undefined) return "[]";
  if (entries.length === 1 && entryTextEnd(only) === only.length) return `[${only}]`;
  const lines = entries.map((entry) => {
    const end = entryTextEnd(entry);
    const text = end === 0 ? entry : `${entry.slice(0, end)},${entry.slice(end)}`;
    return `${indent}${indent}${text}`;
  });
  return `[\n${lines.join("\n")}\n${indent}]`;
}

function defineConfigUsesTernary(content: string, scan: SourceScan): boolean {
  for (const call of content.matchAll(/(^|[^\w$])defineConfig\s*(?:<[^()]*>\s*)?\(/g)) {
    const open = call.index + call[0].length - 1;
    if (!scan.isCode(open)) continue;
    const depth = scan.depthAt(open);
    for (const [i, ch] of scan.codeChars(open + 1)) {
      if (ch === ")" && scan.depthAt(i) === depth + 1) break;
      if (ch === "?" && content[i - 1] !== "?" && content[i + 1] !== "?" && content[i + 1] !== ".") {
        return true;
      }
    }
  }

  return false;
}

/**
 * End of the import statement that starts at `start`: the first code newline
 * at the statement's own bracket depth, so a trailing comment stays attached.
 */
function importEnd(content: string, scan: SourceScan, start: number): number {
  const depth = scan.depthAt(start);
  for (let i = start; i < content.length; i++) {
    if (content.charAt(i) === "\n" && scan.isCode(i) && scan.depthAt(i) === depth) return i;
  }
  return content.length;
}

function findLastImportEnd(content: string, scan: SourceScan): number {
  let lastEnd = 0;
  for (const match of content.matchAll(/^import\s/gm)) {
    if (!scan.isCode(match.index)) continue;
    lastEnd = Math.max(lastEnd, importEnd(content, scan, match.index));
  }
  return lastEnd;
}

function withKnarrImport(content: string): string {
  const importLine = `import knarr from "knarr/vite";\n`;
  const lastEnd = findLastImportEnd(content, scanJs(content));
  if (lastEnd === 0) return importLine + "\n" + content;
  return content.slice(0, lastEnd) + "\n" + importLine + content.slice(lastEnd);
}

function withPluginsKey(content: string, object: ConfigObject, indent: string): string {
  const section = `\n${indent}plugins: [knarr()],`;
  const rest = content.slice(object.bodyStart);
  const emptyObject = /^\s*\}/.exec(rest);
  return emptyObject
    ? content.slice(0, object.bodyStart) + section + "\n" + rest.slice(emptyObject[0].length - 1)
    : content.slice(0, object.bodyStart) + section + rest;
}

/**
 * Heuristic to detect configs that are too complex for automatic rewriting.
 * Returns `complex: false` if safe to rewrite, or the reason it is not.
 */
export function isComplexConfig(content: string): { complex: boolean; reason?: string } {
  const scan = scanJs(content);

  if (!scan.wellFormed) {
    return { complex: true, reason: "unterminated string, comment or bracket" };
  }

  if (defineConfigUsesTernary(content, scan)) {
    return { complex: true, reason: "conditional defineConfig" };
  }

  if (/export\s+default\s+function/.test(content)) {
    return { complex: true, reason: "dynamic export (function)" };
  }

  if (/plugins\s*:\s*\[\s*\.\.\./.test(content)) {
    return { complex: true, reason: "spread operator in plugins array" };
  }

  if (/defineConfig\s*(?:<[^()]*>\s*)?\(\s*async/.test(content) || /mergeConfig\s*\(/.test(content)) {
    return { complex: true, reason: "async or merged config" };
  }

  return { complex: false };
}

/**
 * Add the knarr Vite plugin import and plugin call to a Vite config file.
 * Returns { modified: true } on success, { modified: false, error } on failure.
 */
export async function addKnarrVitePlugin(
  configPath: string,
): Promise<{ modified: boolean; error?: string }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { modified: false, error: "could not read config file" };
  }

  if (hasKnarrPlugin(content)) {
    return { modified: false };
  }

  const complexity = isComplexConfig(content);
  if (complexity.complex) {
    return { modified: false, error: `config too complex (${complexity.reason})` };
  }

  const scan = scanJs(content);
  const object = findConfigObject(content, scan);
  if (!object) {
    return { modified: false, error: "unrecognized Vite config pattern" };
  }

  const plugins = findTopLevelArray(content, scan, object, "plugins");
  if (plugins.kind === "other") {
    return { modified: false, error: `config too complex (${plugins.reason})` };
  }

  const indent = detectIndent(content);
  const withPlugins =
    plugins.kind === "array"
      ? content.slice(0, plugins.start) +
        formatPlugins([...parseArrayEntries(plugins.inner), "knarr()"], indent) +
        content.slice(plugins.end)
      : withPluginsKey(content, object, indent);

  const updated = withKnarrImport(withPlugins);
  if (!scanJs(updated).wellFormed) {
    return { modified: false, error: "config too complex (rewrite would not be well formed)" };
  }

  await atomicWriteFile(configPath, updated);
  return { modified: true };
}

/**
 * Remove the knarr Vite plugin from a config file.
 * Removes the import line and the knarr() call from the plugins array.
 */
export async function removeFromViteConfig(
  configPath: string,
): Promise<{ modified: boolean; error?: string }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { modified: false };
  }

  if (!hasKnarrPlugin(content)) {
    return { modified: false };
  }

  const scan = scanJs(content);
  if (!scan.wellFormed) {
    return { modified: false, error: "unterminated string, comment or bracket" };
  }

  const importRegex = /^import\s+\w+\s+from\s+["']knarr\/vite["'];?\s*\n?/m;
  const importMatch = importRegex.exec(content);
  const hasImport = importMatch !== null && scan.isCode(importMatch.index);

  const object = findConfigObject(content, scan);
  const plugins = object
    ? findTopLevelArray(content, scan, object, "plugins")
    : ({ kind: "missing" } as const);
  const entries = plugins.kind === "array" ? parseArrayEntries(plugins.inner) : [];
  const call = entries.some((entry) => startsWithCode(entry, "knarr("));

  if (plugins.kind !== "array" || !call) {
    return hasImport ? { modified: false, error: "could not find the plugins array" } : { modified: false };
  }

  const kept = entries.flatMap((entry) => {
    if (!startsWithCode(entry, "knarr(")) return [entry];
    const comments = entry.slice(0, entryTextStart(entry)).trim();
    return comments ? [comments] : [];
  });

  const indent = detectIndent(content);
  const rewritten =
    content.slice(0, plugins.start) + formatPlugins(kept, indent) + content.slice(plugins.end);
  const updated = hasImport ? rewritten.replace(importRegex, "") : rewritten;

  if (!scanJs(updated).wellFormed) {
    return { modified: false, error: "could not remove the plugin safely" };
  }

  await atomicWriteFile(configPath, updated);
  return { modified: true };
}
