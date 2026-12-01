import { readFile } from "node:fs/promises";
import { atomicWriteFile } from "./fs.js";
import {
  entryTextEnd,
  entryTextStart,
  findConfigObject,
  findTopLevelArray,
  parseArrayEntries,
  type ArrayValue,
} from "./js-config.js";
import { scanJs, type SourceScan } from "./source-scan.js";
import { isComplexConfig } from "./vite-config.js";

/**
 * Detect the indentation style used in a file.
 */
function detectIndent(content: string): string {
  const match = content.match(/^([ \t]+)\S/m);
  return match?.[1] || "  ";
}

/**
 * The package an entry names, or null when the entry is a spread, an
 * identifier or anything else whose value we cannot read from the text.
 */
function entryPackage(entry: string): string | null {
  const start = entryTextStart(entry);
  if (start === -1) return null;
  const code = entry.slice(start, entryTextEnd(entry));
  return /^(['"])([^'"\\]*)\1$/.exec(code)?.[2] ?? null;
}

function findTranspilePackages(content: string, scan: SourceScan): ArrayValue {
  const object = findConfigObject(content, scan);
  if (!object) return { kind: "missing" };
  return findTopLevelArray(content, scan, object, "transpilePackages");
}

export async function hasTranspilePackage(
  configPath: string,
  packageName: string
): Promise<{ configured: boolean; error?: string }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { configured: false, error: "could not read config file" };
  }

  const value = findTranspilePackages(content, scanJs(content));
  if (value.kind !== "array") {
    return { configured: false };
  }

  return {
    configured: parseArrayEntries(value.inner).some((entry) => entryPackage(entry) === packageName),
  };
}

/**
 * Format array entries, keeping each entry's own text so spreads, identifiers
 * and quote styles the user wrote survive the rewrite.
 */
function formatArray(entries: string[], indent: string): string {
  if (entries.length === 0) return "[]";
  const inline = entries.length <= 3 && entries.every((entry) => entryTextEnd(entry) === entry.length);
  if (inline) return `[${entries.join(", ")}]`;
  const lines = entries.map((entry) => {
    const end = entryTextEnd(entry);
    const text = end === 0 ? entry : `${entry.slice(0, end)},${entry.slice(end)}`;
    return `${indent}${indent}${text}`;
  });
  return `[\n${lines.join("\n")}\n${indent}]`;
}

/**
 * Check if the Next.js config uses a wrapper function pattern.
 * Returns `complex: false` if not complex, or the reason it is.
 */
function isComplexNextConfig(content: string): { complex: boolean; reason?: string } {
  const shared = isComplexConfig(content);
  if (shared.complex) return shared;

  const wrapperRegex = /(?:module\.exports\s*=\s*|export\s+default\s+)[\w.]+\s*\(\s*\{/;
  if (wrapperRegex.test(content)) {
    return { complex: true, reason: "wrapper function pattern" };
  }

  if (/\w+\s*\(\s*\w+\s*\(/.test(content) && content.includes("module.exports")) {
    return { complex: true, reason: "chained wrapper functions" };
  }

  return { complex: false };
}

/**
 * Add a package to transpilePackages in a Next.js config file.
 * Returns { modified: true } on success, { modified: false, error } on failure.
 */
export async function addToTranspilePackages(
  configPath: string,
  packageName: string
): Promise<{ modified: boolean; error?: string }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { modified: false, error: "could not read config file" };
  }

  const complexity = isComplexNextConfig(content);
  if (complexity.complex) {
    return { modified: false, error: `config too complex (${complexity.reason})` };
  }

  const scan = scanJs(content);
  const object = findConfigObject(content, scan);
  if (!object) {
    return { modified: false, error: "unrecognized config pattern" };
  }

  const value = findTopLevelArray(content, scan, object, "transpilePackages");
  if (value.kind === "other") {
    return { modified: false, error: `config too complex (${value.reason})` };
  }

  const indent = detectIndent(content);
  let updated: string;

  if (value.kind === "array") {
    const entries = parseArrayEntries(value.inner);
    if (entries.some((entry) => entryPackage(entry) === packageName)) {
      return { modified: false };
    }
    updated =
      content.slice(0, value.start) +
      formatArray([...entries, `'${packageName}'`], indent) +
      content.slice(value.end);
  } else {
    updated =
      content.slice(0, object.bodyStart) +
      `\n${indent}transpilePackages: ['${packageName}'],` +
      content.slice(object.bodyStart);
  }

  if (!scanJs(updated).wellFormed) {
    return { modified: false, error: "config too complex (rewrite would not be well formed)" };
  }

  await atomicWriteFile(configPath, updated);
  return { modified: true };
}

/**
 * Remove a package from transpilePackages in a Next.js config file.
 * Leaves entries Knarr did not write, including spreads and identifiers.
 */
export async function removeFromTranspilePackages(
  configPath: string,
  packageName: string
): Promise<{ modified: boolean }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { modified: false };
  }

  const scan = scanJs(content);
  if (!scan.wellFormed) return { modified: false };

  const value = findTranspilePackages(content, scan);
  if (value.kind !== "array") return { modified: false };

  const entries = parseArrayEntries(value.inner);
  if (!entries.some((entry) => entryPackage(entry) === packageName)) return { modified: false };

  const kept = entries.flatMap((entry) => {
    if (entryPackage(entry) !== packageName) return [entry];
    const comments = entry.slice(0, entryTextStart(entry)).trim();
    return comments ? [comments] : [];
  });

  const updated =
    content.slice(0, value.start) +
    formatArray(kept, detectIndent(content)) +
    content.slice(value.end);
  if (!scanJs(updated).wellFormed) return { modified: false };

  await atomicWriteFile(configPath, updated);
  return { modified: true };
}
