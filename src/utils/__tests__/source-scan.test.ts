import { describe, expect, it } from "vitest";
import { scanCss, scanJs, type SourceScan } from "../source-scan.js";

function code(scan: SourceScan, source: string): string {
  return Array.from(scan.codeChars(), ([, ch]) => ch).join("").replace(/\s+/g, " ").trim();
}

function jsCode(source: string): string {
  return code(scanJs(source), source);
}

describe("scanJs", () => {
  it.each([
    ["line comments", "a // don't ' \" `\nb", "a b"],
    ["block comments", "a /* ' \" */ b", "a b"],
    ["strings and their escapes", `a = "x\\"y" + 'z'`, "a = +"],
    ["template text, keeping ${} expressions as code", "a = `x ${ b } /* y */`", "a = b"],
    ["a template nested in an expression", "a = `${ `in` }`", "a ="],
    ["a regex holding a quote", "p.replace(/'/g, \"\")", "p.replace(, )"],
    ["a regex holding a slash in a class", "x = /[/]/.test(y)", "x = .test(y)"],
    ["division, which is not a regex", "x = width / height", "x = width / height"],
    ["a regex after return", "f = () => { return /a'b/ }", "f = () => { return }"],
  ])("reads past %s", (_case, source, expected) => {
    expect(jsCode(source)).toBe(expected);
  });

  it("counts bracket depth over code only", () => {
    const source = 'a([{ "[[[" }])';
    const scan = scanJs(source);
    expect(scan.depthAt(source.indexOf("{"))).toBe(2);
    expect(scan.depthAt(source.length)).toBe(0);
    expect(scan.wellFormed).toBe(true);
  });

  it("tells comments apart from literals", () => {
    const source = "'a' /* b */";
    const scan = scanJs(source);
    expect(scan.isComment(0)).toBe(false);
    expect(scan.isCode(0)).toBe(false);
    expect(scan.isComment(source.indexOf("/*"))).toBe(true);
  });

  it.each([
    ["an unterminated string", 'a = "x'],
    ["a string broken by a newline", 'a = "x\nb = 1'],
    ["an unterminated block comment", "a /* x"],
    ["an unterminated template", "a = `x"],
    ["an unterminated regex", "a = /x"],
    ["an unmatched bracket", "a = {"],
    ["a stray closing bracket", "a = }"],
  ])("reports %s as not well formed", (_case, source) => {
    expect(scanJs(source).wellFormed).toBe(false);
  });
});

describe("scanCss", () => {
  it("keeps // and / as CSS, and still reads comments and strings", () => {
    const source = '@import url(https://x/y);\n/* c */\n@source "a";';
    const scan = scanCss(source);
    expect(code(scan, source)).toBe("@import url(https://x/y); @source ;");
    expect(scan.wellFormed).toBe(true);
  });

  it("counts blocks so a directive inside @theme is not top level", () => {
    const source = '@theme {\n  @source "x";\n}\n';
    const scan = scanCss(source);
    expect(scan.depthAt(source.indexOf("@source"))).toBe(1);
    expect(scan.wellFormed).toBe(true);
  });

  it("reports an unclosed block as not well formed", () => {
    expect(scanCss("@theme {\n").wellFormed).toBe(false);
  });
});
