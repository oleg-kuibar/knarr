import { readFile } from "node:fs/promises";
import { atomicWriteFile } from "./fs.js";
import {
  closingIndex,
  entryTextEnd,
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

function selectsConfigWithTernary(content: string, scan: SourceScan): boolean {
  const heads = /(?<![\w$.])(?:defineConfig\s*(?:<[^()]*>\s*)?\(|export\s+default\s|module\.exports\s*=)/g;
  for (const head of content.matchAll(heads)) {
    if (scan.isCode(head.index) && hasTopLevelTernary(content, scan, head.index + head[0].length)) return true;
  }
  return false;
}

function hasTopLevelTernary(content: string, scan: SourceScan, start: number): boolean {
  const depth = scan.depthAt(start);
  for (const [i, ch] of scan.codeChars(start)) {
    if (scan.depthAt(i) !== depth) continue;
    if (ch === ";" || ch === ")" || ch === "]" || ch === "}") return false;
    if (ch === "?" && content[i - 1] !== "?" && content[i + 1] !== "?" && content[i + 1] !== ".") return true;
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

function usesKnarrIdentifier(content: string, scan: SourceScan): boolean {
  for (const match of content.matchAll(/(?<![\w$.])knarr(?![\w$]|\s*:)/g)) {
    if (scan.isCode(match.index)) return true;
  }
  return false;
}

function withKnarrImport(content: string): string {
  const importLine = `import knarr from "knarr/vite";\n`;
  const lastEnd = findLastImportEnd(content, scanJs(content));
  if (lastEnd === 0) return importLine + "\n" + content;
  return content.slice(0, lastEnd) + "\n" + importLine.trimEnd() + content.slice(lastEnd);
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

  if (selectsConfigWithTernary(content, scan)) {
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
  installKnarr: () => Promise<boolean>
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
  if (usesKnarrIdentifier(content, scan)) {
    return { modified: false, error: "the config already uses the name `knarr`" };
  }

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

  if (!(await installKnarr())) {
    return { modified: false, error: KNARR_NOT_INSTALLED };
  }
  await atomicWriteFile(configPath, updated);
  return { modified: true };
}

export const KNARR_NOT_INSTALLED = "knarr is not installed";

const KNARR_IMPORT = /^import\s+[\w$]+\s+from\s+["']knarr\/vite["'];?[ \t]*(?:\r?\n|$)/m;

function nearestCode(content: string, scan: SourceScan, from: number, step: 1 | -1): number {
  for (let i = from; i >= 0 && i < content.length; i += step) {
    if (scan.isCode(i) && content.charAt(i).trim()) return i;
  }
  return -1;
}

function withoutKnarrCall(content: string): string | null {
  const scan = scanJs(content);
  const object = findConfigObject(content, scan);
  const plugins = object ? findTopLevelArray(content, scan, object, "plugins") : null;
  if (plugins?.kind !== "array") return null;
  const depth = scan.depthAt(plugins.start) + 1;

  for (const match of content.matchAll(/(^|[^\w$.])knarr\s*\(/g)) {
    const start = match.index + (match[1]?.length ?? 0);
    if (start <= plugins.start || start >= plugins.end) continue;
    if (!scan.isCode(start) || scan.depthAt(start) !== depth) continue;
    const end = closingIndex(scan, match.index + match[0].length - 1, ")") + 1;
    const prev = nearestCode(content, scan, start - 1, -1);
    const next = nearestCode(content, scan, end, 1);
    if (end === 0 || !"[,".includes(content.charAt(prev)) || !",]".includes(content.charAt(next))) continue;
    return withoutEntry(content, start, end, prev, next);
  }
  return null;
}

function withoutEntry(content: string, start: number, end: number, prev: number, next: number): string {
  const lineStart = content.lastIndexOf("\n", start - 1) + 1;
  const newline = content.indexOf("\n", end);
  const lineEnd = newline === -1 ? content.length : newline + 1;
  const ownLine =
    /^[ \t]*$/.test(content.slice(lineStart, start)) &&
    /^[ \t]*,?[ \t]*(?:\/\/.*)?\r?\n?$/.test(content.slice(end, lineEnd)) &&
    (next < lineEnd || content.charAt(next) === "]");
  if (ownLine) return content.slice(0, lineStart) + content.slice(lineEnd);

  if (content.charAt(next) === ",") {
    let resume = next + 1;
    while (/[ \t]/.test(content.charAt(resume))) resume++;
    return content.slice(0, start) + content.slice(resume);
  }
  let from = start;
  while (/[ \t]/.test(content.charAt(from - 1))) from--;
  if (content.charAt(prev) === ",") return content.slice(0, prev) + content.slice(prev + 1, from) + content.slice(end);
  return content.slice(0, from) + content.slice(end);
}

/**
 * Remove the knarr Vite plugin from a config file: the `knarr()` entry (its
 * whole line when it sits on one) and the `knarr/vite` import, leaving every
 * other byte alone. Refuses the configs that `addKnarrVitePlugin` refuses.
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

  const complexity = isComplexConfig(content);
  if (complexity.complex) {
    return { modified: false, error: `config too complex (${complexity.reason})` };
  }

  let updated = content;
  for (let next = withoutKnarrCall(updated); next !== null; next = withoutKnarrCall(updated)) {
    updated = next;
  }

  const found = KNARR_IMPORT.exec(updated);
  const knarrImport = found && scanJs(updated).isCode(found.index) ? found : null;
  if (updated === content) {
    return knarrImport ? { modified: false, error: "could not find the plugins array" } : { modified: false };
  }
  if (knarrImport) {
    const rest = updated.slice(knarrImport.index + knarrImport[0].length);
    updated = updated.slice(0, knarrImport.index) + (knarrImport.index === 0 ? rest.replace(/^\r?\n/, "") : rest);
  }

  if (!scanJs(updated).wellFormed) {
    return { modified: false, error: "could not remove the plugin safely" };
  }

  await atomicWriteFile(configPath, updated);
  return { modified: true };
}
