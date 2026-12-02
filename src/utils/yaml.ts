export type YamlValue = string | YamlValue[] | Map<string, YamlValue>;

interface Line {
  indent: number;
  text: string;
}

interface Parsed<T> {
  value: T;
  end: number;
}

/**
 * Read the YAML that workspace manifests are written in: block and flow collections, quoted and plain
 * scalars, comments, anchors and aliases. Every scalar is a string, and a block scalar reads as "".
 */
export function parseYaml(source: string): YamlValue {
  const lines = toLines(source);
  const anchors = new Map<string, YamlValue>();
  let next = 0;

  const block = (): YamlValue => {
    const line = lines[next];
    if (!line) return "";
    if (isSequenceItem(line.text)) return sequence(line.indent);
    if (splitKey(line.text)) return mapping(line.indent);
    next++;
    return inline(line.text, line.indent - 1, line.indent);
  };

  const sequence = (indent: number): YamlValue[] => {
    const items: YamlValue[] = [];
    for (let line = lines[next]; line?.indent === indent && isSequenceItem(line.text); line = lines[next]) {
      const body = line.text.slice(1).trimStart();
      if (isSequenceItem(body) || splitKey(body)) {
        lines[next] = { indent: indent + line.text.length - body.length, text: body };
        items.push(block());
      } else {
        next++;
        items.push(inline(body, indent, indent + 1));
      }
    }
    return items;
  };

  const mapping = (indent: number): Map<string, YamlValue> => {
    const entries = new Map<string, YamlValue>();
    for (let line = lines[next]; line && line.indent >= indent; line = lines[next]) {
      const entry = line.indent === indent ? splitKey(line.text) : null;
      if (!entry && line.indent === indent && isSequenceItem(line.text)) break;
      next++;
      if (entry) entries.set(entry.key, inline(entry.rest, indent, indent));
    }
    return entries;
  };

  const inline = (text: string, indent: number, sequenceIndent: number): YamlValue => {
    const anchor = /^(?:!\S*\s+)*&(\S+)\s*/.exec(text);
    const rest = text.replace(/^(?:[&!]\S*(?:\s+|$))+/, "");
    const value = unanchored(rest, indent, sequenceIndent);
    if (anchor?.[1]) anchors.set(anchor[1], value);
    return value;
  };

  const unanchored = (text: string, indent: number, sequenceIndent: number): YamlValue => {
    if (text === "" || text.startsWith("#")) {
      const line = lines[next];
      return line && line.indent >= (isSequenceItem(line.text) ? sequenceIndent : indent + 1) ? block() : "";
    }
    const alias = /^\*(\S+)/.exec(text)?.[1];
    if (alias) return anchors.get(alias) ?? "";
    if (/^["'[{]/.test(text)) {
      let parsed = flowValue(text, 0, anchors);
      for (let line = lines[next]; !parsed && line; line = lines[next]) {
        text += `\n${line.text}`;
        next++;
        parsed = flowValue(text, 0, anchors);
      }
      return parsed?.value ?? "";
    }
    const continuation: string[] = [];
    for (let line = lines[next]; line && line.indent > indent; line = lines[next]) {
      continuation.push(stripComment(line.text));
      next++;
    }
    return /^[|>]/.test(text) ? "" : [stripComment(text), ...continuation].join(" ");
  };

  return block();
}

function toLines(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.replace(/^﻿/, "").split(/\r?\n/)) {
    const text = raw.trim();
    if (text === "..." && lines.length > 0) break;
    if (text === "" || text.startsWith("#") || /^(?:---(?:\s|$)|%)/.test(raw)) continue;
    lines.push({ indent: raw.length - raw.trimStart().length, text });
  }
  return lines;
}

function isSequenceItem(text: string): boolean {
  return /^-(?:\s|$)/.test(text);
}

function stripComment(text: string): string {
  return text.replace(/\s#.*$/, "").trimEnd();
}

function splitKey(text: string): { key: string; rest: string } | null {
  if (/^["']/.test(text)) {
    const quoted = quotedScalar(text, 0);
    const colon = quoted && /^\s*:(?:\s+|$)/.exec(text.slice(quoted.end));
    return colon ? { key: quoted.value, rest: text.slice(quoted.end + colon[0].length) } : null;
  }
  if (/^[[{]/.test(text)) return null;
  const colon = /:(?:\s+|$)/.exec(text);
  const key = colon && text.slice(0, colon.index).trimEnd();
  if (!key || /\s#/.test(key)) return null;
  return { key, rest: text.slice(colon.index + colon[0].length) };
}

function quotedScalar(text: string, start: number): Parsed<string> | null {
  const quote = text[start];
  let value = "";
  for (let at = start + 1; at < text.length; at++) {
    const char = text[at] ?? "";
    if (quote === '"' && char === "\\") {
      const escape = /^\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/.exec(text.slice(at, at + 6));
      const code = escape?.[1] ?? escape?.[2];
      value += code ? String.fromCharCode(Number.parseInt(code, 16)) : (text[at + 1] ?? "");
      at += escape ? escape[0].length - 1 : 1;
    } else if (char !== quote) {
      value += char === "\n" ? " " : char;
    } else if (quote === "'" && text[at + 1] === "'") {
      value += "'";
      at++;
    } else {
      return { value, end: at + 1 };
    }
  }
  return null;
}

function skipBlanks(text: string, start: number): number {
  const blanks = /^(?:\s+(?:#[^\n]*)?|#[^\n]*)*/.exec(text.slice(start));
  return start + (blanks?.[0].length ?? 0);
}

function flowValue(text: string, start: number, anchors: Map<string, YamlValue>): Parsed<YamlValue> | null {
  const at = skipBlanks(text, start);
  if (text[at] === "[") return flowSequence(text, at, anchors);
  if (text[at] === "{") return flowMapping(text, at, anchors);
  if (text[at] === '"' || text[at] === "'") return quotedScalar(text, at);
  const plain = /^(?:(?!\s#|:(?:\s|[,[\]{}]|$))[^,[\]{}])*/.exec(text.slice(at))?.[0] ?? "";
  const value = plain.trim();
  return { value: value.startsWith("*") ? (anchors.get(value.slice(1)) ?? "") : value, end: at + plain.length };
}

function flowSequence(text: string, start: number, anchors: Map<string, YamlValue>): Parsed<YamlValue[]> | null {
  const value: YamlValue[] = [];
  let at = skipBlanks(text, start + 1);
  while (text[at] !== "]") {
    const item = flowValue(text, at, anchors);
    if (!item) return null;
    if (item.end > at) value.push(item.value);
    at = skipBlanks(text, item.end);
    if (text[at] === ",") at = skipBlanks(text, at + 1);
    else if (text[at] !== "]") return null;
  }
  return { value, end: at + 1 };
}

function flowMapping(text: string, start: number, anchors: Map<string, YamlValue>): Parsed<Map<string, YamlValue>> | null {
  const value = new Map<string, YamlValue>();
  let at = skipBlanks(text, start + 1);
  while (text[at] !== "}") {
    const key = flowValue(text, at, anchors);
    if (!key) return null;
    at = skipBlanks(text, key.end);
    let entry: YamlValue = "";
    if (text[at] === ":") {
      const parsed = flowValue(text, at + 1, anchors);
      if (!parsed) return null;
      entry = parsed.value;
      at = skipBlanks(text, parsed.end);
    }
    if (typeof key.value === "string" && key.value !== "") value.set(key.value, entry);
    if (text[at] === ",") at = skipBlanks(text, at + 1);
    else if (text[at] !== "}") return null;
  }
  return { value, end: at + 1 };
}
