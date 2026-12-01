const CODE = 0;
const COMMENT = 1;
const LITERAL = 2;

const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "do",
  "else",
  "case",
  "yield",
  "await",
  "throw",
]);

const IDENTIFIER_CHAR = /[\w$]/;
const WHITESPACE = /\s/;

interface Dialect {
  lineComments: boolean;
  templates: boolean;
  regexLiterals: boolean;
}

/**
 * A character-level reading of a source file, telling code apart from
 * comments, strings, template chunks and regex literals.
 */
export interface SourceScan {
  /** Whether the character at `index` is code rather than part of a comment, string, template chunk or regex literal. */
  isCode(index: number): boolean;
  /** Whether the character at `index` belongs to a comment. */
  isComment(index: number): boolean;
  /** How many code brackets (`(`, `[`, `{`) are still open before `index`. */
  depthAt(index: number): number;
  /** Code characters from `start` onwards, as `[index, character]` pairs. */
  codeChars(start?: number): Generator<[number, string]>;
  /** Whether every comment and literal closed and every bracket matched. */
  wellFormed: boolean;
}

/** Read a JavaScript or TypeScript source, treating `${}` interiors as code. */
export function scanJs(source: string): SourceScan {
  return scan(source, { lineComments: true, templates: true, regexLiterals: true });
}

/** Read a CSS source, where `//` starts nothing and `/` is never a regex. */
export function scanCss(source: string): SourceScan {
  return scan(source, { lineComments: false, templates: false, regexLiterals: false });
}

function scan(source: string, dialect: Dialect): SourceScan {
  const kinds = new Uint8Array(source.length);
  const depths = new Int32Array(source.length + 1);
  const expressions: number[] = [];
  let depth = 0;
  let closed = true;
  let matched = true;
  let templateText = false;
  let valueBefore = false;
  let word = "";
  let i = 0;

  const mark = (from: number, to: number, kind: number): void => {
    for (let j = from; j < Math.min(to, source.length); j++) {
      kinds[j] = kind;
      depths[j] = depth;
    }
  };

  while (i < source.length) {
    const ch = source.charAt(i);

    if (templateText) {
      if (ch === "\\") {
        mark(i, i + 2, LITERAL);
        i += 2;
      } else if (ch === "`") {
        mark(i, i + 1, LITERAL);
        templateText = false;
        valueBefore = true;
        i++;
      } else if (ch === "$" && source.charAt(i + 1) === "{") {
        mark(i, i + 2, LITERAL);
        expressions.push(depth);
        templateText = false;
        i += 2;
      } else {
        mark(i, i + 1, LITERAL);
        i++;
      }
      continue;
    }

    if (ch === "}" && expressions.at(-1) === depth) {
      mark(i, i + 1, LITERAL);
      expressions.pop();
      templateText = true;
      i++;
      continue;
    }

    if (dialect.lineComments && ch === "/" && source.charAt(i + 1) === "/") {
      const newline = source.indexOf("\n", i);
      const end = newline === -1 ? source.length : newline;
      mark(i, end, COMMENT);
      i = end;
      continue;
    }

    if (ch === "/" && source.charAt(i + 1) === "*") {
      const found = source.indexOf("*/", i + 2);
      if (found === -1) closed = false;
      const end = found === -1 ? source.length : found + 2;
      mark(i, end, COMMENT);
      i = end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      let end = i + 1;
      let terminated = false;
      while (end < source.length) {
        const c = source.charAt(end);
        if (c === "\\") {
          end += 2;
          continue;
        }
        if (c === "\n") break;
        end++;
        if (c === ch) {
          terminated = true;
          break;
        }
      }
      if (!terminated) closed = false;
      mark(i, end, LITERAL);
      i = Math.max(end, i + 1);
      valueBefore = true;
      continue;
    }

    if (dialect.templates && ch === "`") {
      mark(i, i + 1, LITERAL);
      templateText = true;
      i++;
      continue;
    }

    if (dialect.regexLiterals && ch === "/" && !valueBefore) {
      let end = i + 1;
      let inClass = false;
      let terminated = false;
      while (end < source.length) {
        const c = source.charAt(end);
        if (c === "\\") {
          end += 2;
          continue;
        }
        if (c === "\n") break;
        end++;
        if (inClass) {
          if (c === "]") inClass = false;
        } else if (c === "[") {
          inClass = true;
        } else if (c === "/") {
          terminated = true;
          break;
        }
      }
      if (!terminated) closed = false;
      while (terminated && /[a-z]/.test(source.charAt(end))) end++;
      mark(i, end, LITERAL);
      i = Math.max(end, i + 1);
      valueBefore = true;
      continue;
    }

    kinds[i] = CODE;
    depths[i] = depth;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) matched = false;
    }
    if (IDENTIFIER_CHAR.test(ch)) {
      word += ch;
      valueBefore = !REGEX_KEYWORDS.has(word);
    } else if (WHITESPACE.test(ch)) {
      word = "";
    } else {
      word = "";
      valueBefore = ch === ")" || ch === "]";
    }
    i++;
  }

  if (templateText) closed = false;
  depths[source.length] = depth;

  return {
    isCode: (index) => kinds[index] === CODE,
    isComment: (index) => kinds[index] === COMMENT,
    depthAt: (index) => depths[Math.max(0, Math.min(index, source.length))] ?? 0,
    *codeChars(start = 0) {
      for (let j = Math.max(0, start); j < source.length; j++) {
        if (kinds[j] === CODE) yield [j, source.charAt(j)];
      }
    },
    wellFormed: closed && matched && depth === 0,
  };
}
