import { readFile } from "node:fs/promises";
import { atomicWriteFile } from "./fs.js";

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

function* codeChars(source: string, start = 0): Generator<[number, string]> {
  let i = start;
  let inString: string | false = false;

  while (i < source.length) {
    const ch = source.charAt(i);

    if (ch === "\\") {
      i += 2;
      continue;
    }

    if (inString) {
      if (ch === inString) inString = false;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
      i++;
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      const newline = source.indexOf("\n", i);
      i = newline === -1 ? source.length : newline + 1;
      continue;
    }

    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }

    yield [i, ch];
    i++;
  }
}

function bracketDelta(ch: string): number {
  if (ch === "[" || ch === "(" || ch === "{") return 1;
  if (ch === "]" || ch === ")" || ch === "}") return -1;
  return 0;
}

function defineConfigUsesTernary(content: string): boolean {
  const callRegex = /(^|[^A-Za-z0-9_$])defineConfig\s*\(/g;

  while (callRegex.exec(content) !== null) {
    let depth = 1;
    for (const [i, ch] of codeChars(content, callRegex.lastIndex)) {
      if (ch === "?" && content[i - 1] !== "?" && content[i + 1] !== "?" && content[i + 1] !== ".") {
        return true;
      }
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth === 0) {
        callRegex.lastIndex = i + 1;
        break;
      }
    }
  }

  return false;
}

function parsePluginItems(str: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let itemStart = 0;

  for (const [i, ch] of codeChars(str)) {
    depth += bracketDelta(ch);
    if (ch === "," && depth === 0) {
      const lineEnd = str.indexOf("\n", i);
      const next = lineEnd === -1 ? str.length : lineEnd;
      const tail = str.slice(i + 1, next);
      const ownsTail = /^\s*(?:\/\/|$)/.test(tail);
      items.push(str.slice(itemStart, i) + (ownsTail ? tail : ""));
      itemStart = ownsTail ? next : i + 1;
    }
  }
  items.push(str.slice(itemStart));

  return items.map((item) => item.trim()).filter(Boolean);
}

function firstCode(item: string): number {
  for (const [i] of codeChars(item)) {
    if (item.charAt(i).trim()) return i;
  }
  return -1;
}

function startsWithCode(item: string, prefix: string): boolean {
  const start = firstCode(item);
  return start !== -1 && item.startsWith(prefix, start);
}

function codeEnd(item: string): number {
  let end = 0;
  for (const [i, ch] of codeChars(item)) {
    if (ch.trim()) end = i + 1;
  }
  return end;
}

function formatPlugins(items: string[], indent: string): string {
  const [only] = items;
  if (only === undefined) return "[]";
  if (items.length === 1 && codeEnd(only) === only.length) return `[${only}]`;
  const lines = items.map((item) => {
    const end = codeEnd(item);
    const entry = end === 0 ? item : `${item.slice(0, end)},${item.slice(end)}`;
    return `${indent}${indent}${entry}`;
  });
  return `[\n${lines.join("\n")}\n${indent}]`;
}

/**
 * Find the `plugins: [...]` array in config content using balanced bracket
 * scanning. Handles nested `[]`, `()`, `{}`, string literals, and comments.
 * Returns the start index of `[`, end index after `]`, and the inner content.
 */
function findPluginsArray(
  content: string
): { start: number; end: number; inner: string } | null {
  const code = new Set(Array.from(codeChars(content), ([i]) => i));
  const match = Array.from(content.matchAll(/plugins\s*:\s*\[/g)).find((m) => code.has(m.index));
  if (!match) return null;

  const bracketStart = match.index + match[0].length - 1;
  let depth = 1;
  for (const [i, ch] of codeChars(content, bracketStart + 1)) {
    depth += bracketDelta(ch);
    if (depth === 0) {
      return { start: bracketStart, end: i + 1, inner: content.slice(bracketStart + 1, i) };
    }
  }

  return null;
}

/**
 * Find the end position of the last import statement, handling multi-line
 * imports like `import { foo,\n  bar } from "..."`.
 */
function findLastImportEnd(content: string): number {
  let lastEnd = 0;
  const importRegex = /^import\s/gm;
  let match;

  while ((match = importRegex.exec(content)) !== null) {
    const start = match.index;
    // Find the end of this import — look for the semicolon or newline after `from "..."`
    // Handle multi-line: scan for closing quote after `from`
    let pos = start + match[0].length;

    // Simple approach: find the next unquoted semicolon or end of statement
    let inString: string | false = false;
    let braceDepth = 0;
    while (pos < content.length) {
      const ch = content[pos];

      if (inString) {
        if (ch === inString) inString = false;
        pos++;
        continue;
      }

      if (ch === '"' || ch === "'" || ch === "`") {
        inString = ch;
        pos++;
        continue;
      }

      if (ch === "{") braceDepth++;
      if (ch === "}") braceDepth--;

      // End of import: semicolon at top level, or newline after from "..."
      if (ch === ";" && braceDepth <= 0) {
        pos++;
        break;
      }

      // Newline after closing quote (no semicolon style)
      if (ch === "\n" && braceDepth <= 0) {
        // Check if previous non-whitespace was a quote (end of from "...")
        const before = content.slice(start, pos).trimEnd();
        if (before.endsWith('"') || before.endsWith("'")) {
          break;
        }
        // Otherwise it's a multi-line import, continue
      }

      pos++;
    }

    lastEnd = pos;
  }

  return lastEnd;
}

/**
 * Heuristic to detect configs that are too complex for automatic rewriting.
 * Returns null if safe to rewrite, or a reason string if too complex.
 */
export function isComplexConfig(content: string): { complex: boolean; reason?: string } {
  // Conditional config: ternary with defineConfig
  if (defineConfigUsesTernary(content)) {
    return { complex: true, reason: "conditional defineConfig" };
  }

  // Dynamic export: export default function, or factory pattern
  if (/export\s+default\s+function/.test(content)) {
    return { complex: true, reason: "dynamic export (function)" };
  }

  // Spread into plugins: plugins: [...otherPlugins, ...]
  if (/plugins\s*:\s*\[\s*\.\.\./.test(content)) {
    return { complex: true, reason: "spread operator in plugins array" };
  }

  // Wrapper function: mergeConfig, defineConfig(async () => ...)
  if (/defineConfig\s*\(\s*async/.test(content) || /mergeConfig\s*\(/.test(content)) {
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
    return { modified: false }; // already configured
  }

  // Check complexity before attempting rewrite
  const complexity = isComplexConfig(content);
  if (complexity.complex) {
    return { modified: false, error: `config too complex (${complexity.reason})` };
  }

  const indent = detectIndent(content);

  // Phase 1: Add knarr() to plugins array
  const pluginsArr = findPluginsArray(content);

  if (pluginsArr) {
    const items = parsePluginItems(pluginsArr.inner);
    items.push("knarr()");
    const newPlugins = formatPlugins(items, indent);
    content =
      content.slice(0, pluginsArr.start) +
      newPlugins +
      content.slice(pluginsArr.end);
  } else {
    // Pattern 2: config object exists but no plugins array
    const configObjRegex =
      /(?:defineConfig\s*\(\s*\{|export\s+default\s+\{)/;
    const configObjMatch = configObjRegex.exec(content);

    if (configObjMatch) {
      const insertPos = configObjMatch.index + configObjMatch[0].length;
      const newSection = `\n${indent}plugins: [knarr()],`;
      // Empty object (`defineConfig({})`): put the closing brace on its own line.
      const rest = content.slice(insertPos);
      const emptyObject = /^\s*\}/.exec(rest);
      content = emptyObject
        ? content.slice(0, insertPos) + newSection + "\n" + rest.slice(emptyObject[0].length - 1)
        : content.slice(0, insertPos) + newSection + rest;
    } else {
      return {
        modified: false,
        error: "unrecognized Vite config pattern",
      };
    }
  }

  // Phase 2: Add import statement after the last existing import
  const importLine = `import knarr from "knarr/vite";\n`;
  const lastEnd = findLastImportEnd(content);

  if (lastEnd > 0) {
    // Insert after last import
    content =
      content.slice(0, lastEnd) +
      "\n" +
      importLine +
      content.slice(lastEnd);
  } else {
    // No imports found — prepend
    content = importLine + "\n" + content;
  }

  await atomicWriteFile(configPath, content);
  return { modified: true };
}

/**
 * Remove the knarr Vite plugin from a config file.
 * Removes the import line and the knarr() call from the plugins array.
 */
export async function removeFromViteConfig(
  configPath: string,
): Promise<{ modified: boolean }> {
  let content: string;
  try {
    content = await readFile(configPath, "utf-8");
  } catch {
    return { modified: false };
  }

  if (!hasKnarrPlugin(content)) {
    return { modified: false };
  }

  let modified = false;

  // Remove the import line
  const importRegex =
    /^import\s+\w+\s+from\s+["']knarr\/vite["'];?\s*\n?/m;
  if (importRegex.test(content)) {
    content = content.replace(importRegex, "");
    modified = true;
  }

  // Remove knarr() from plugins array using balanced bracket parser
  const pluginsArr = findPluginsArray(content);
  if (pluginsArr) {
    const items = parsePluginItems(pluginsArr.inner);
    const filtered = items.flatMap((item) => {
      if (!startsWithCode(item, "knarr(")) return [item];
      const comments = item.slice(0, firstCode(item)).trim();
      return comments ? [comments] : [];
    });
    if (items.some((item) => startsWithCode(item, "knarr("))) {
      const indent = detectIndent(content);
      const newPlugins = formatPlugins(filtered, indent);
      content =
        content.slice(0, pluginsArr.start) +
        newPlugins +
        content.slice(pluginsArr.end);
      modified = true;
    }
  }

  if (modified) {
    await atomicWriteFile(configPath, content);
  }

  return { modified };
}
