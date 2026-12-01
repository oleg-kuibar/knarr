import { scanJs, type SourceScan } from "./source-scan.js";

const CONFIG_OBJECT_HEADS = [
  /(^|[^\w$.])defineConfig\s*\(\s*\{/g,
  /(^|[^\w$.])defineConfig\s*\(\s*(?:\([^()]*\)|[\w$]+)\s*=>\s*\(\s*\{/g,
  /(^|[^\w$.])module\.exports\s*=\s*\{/g,
  /(^|[^\w$.])export\s+default\s*\{/g,
  /(^|[^\w$.])(?:const|let|var)\s+[\w$]*[Cc]onfig[\w$]*\s*(?::[^=;{}]*)?=\s*\{/g,
];

/** The body of the object literal a config file exports. */
export interface ConfigObject {
  /** Index just past the object's `{`. */
  bodyStart: number;
  /** Index of the object's `}`. */
  bodyEnd: number;
}

/** What a config object holds under one key: nothing, an array literal, or something we cannot rewrite. */
export type ArrayValue =
  | { kind: "missing" }
  | { kind: "array"; start: number; end: number; inner: string }
  | { kind: "other"; reason: string };

/** Locate the exported config object literal, ignoring heads inside comments and strings. */
export function findConfigObject(content: string, scan: SourceScan): ConfigObject | null {
  for (const pattern of CONFIG_OBJECT_HEADS) {
    for (const match of content.matchAll(pattern)) {
      const brace = match.index + match[0].length - 1;
      if (!scan.isCode(brace)) continue;
      const bodyEnd = closingIndex(scan, brace, "}");
      if (bodyEnd !== -1) return { bodyStart: brace + 1, bodyEnd };
    }
  }
  return null;
}

/** Look up one key of the config object, matching only a real key at the object's own depth. */
export function findTopLevelArray(
  content: string,
  scan: SourceScan,
  object: ConfigObject,
  key: string,
): ArrayValue {
  const depth = scan.depthAt(object.bodyStart);
  const pattern = new RegExp(`(^|[^\\w$.])(["']?)(${key})\\2\\s*:\\s*`, "g");

  for (const match of content.matchAll(pattern)) {
    const keyAt = match.index + (match[1]?.length ?? 0);
    if (keyAt < object.bodyStart || keyAt > object.bodyEnd) continue;
    if (scan.depthAt(keyAt) !== depth) continue;

    if (match[2]) {
      if (scan.isCode(keyAt) || (keyAt > 0 && !scan.isCode(keyAt - 1))) continue;
      return { kind: "other", reason: `${key} is a quoted key` };
    }
    if (!scan.isCode(keyAt)) continue;

    const valueAt = match.index + match[0].length;
    if (content.charAt(valueAt) !== "[" || !scan.isCode(valueAt)) {
      return { kind: "other", reason: `${key} is not an array literal` };
    }
    const close = closingIndex(scan, valueAt, "]");
    if (close === -1) return { kind: "other", reason: `${key} is not an array literal` };
    return { kind: "array", start: valueAt, end: close + 1, inner: content.slice(valueAt + 1, close) };
  }

  return { kind: "missing" };
}

function closingIndex(scan: SourceScan, open: number, closer: string): number {
  const depth = scan.depthAt(open);
  for (const [i, ch] of scan.codeChars(open + 1)) {
    if (ch !== ")" && ch !== "]" && ch !== "}") continue;
    if (scan.depthAt(i) !== depth + 1) continue;
    return ch === closer ? i : -1;
  }
  return -1;
}

/**
 * Split the inside of an array literal into entries, keeping each entry's own
 * text, including a comment that sits on the entry's line.
 */
export function parseArrayEntries(inner: string): string[] {
  const scan = scanJs(inner);
  const entries: string[] = [];
  let start = 0;

  for (const [i, ch] of scan.codeChars()) {
    if (ch !== "," || scan.depthAt(i) !== 0) continue;
    const newline = inner.indexOf("\n", i);
    const next = newline === -1 ? inner.length : newline;
    const tail = inner.slice(i + 1, next);
    const ownsTail = /^\s*(?:\/\/|$)/.test(tail);
    entries.push(inner.slice(start, i) + (ownsTail ? tail : ""));
    start = ownsTail ? next : i + 1;
  }
  entries.push(inner.slice(start));

  return entries.map((entry) => entry.trim()).filter(Boolean);
}

/** Index of an entry's first character outside a comment, or -1 when the entry is all comment. */
export function entryTextStart(entry: string): number {
  const scan = scanJs(entry);
  for (let i = 0; i < entry.length; i++) {
    if (!scan.isComment(i) && entry.charAt(i).trim()) return i;
  }
  return -1;
}

/** Index just past an entry's last character outside a comment, so a comma goes before a trailing comment. */
export function entryTextEnd(entry: string): number {
  const scan = scanJs(entry);
  let end = 0;
  for (let i = 0; i < entry.length; i++) {
    if (!scan.isComment(i) && entry.charAt(i).trim()) end = i + 1;
  }
  return end;
}
