import { describe, expect, it } from "vitest";
import { parseYaml, type YamlValue } from "../yaml.js";

function plain(value: YamlValue | undefined): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, entry]) => [key, plain(entry)]));
  return Array.isArray(value) ? value.map(plain) : value;
}

describe("parseYaml", () => {
  it.each<[string, string, unknown]>([
    ["an indented list", "packages:\n  - packages/*\n  - apps/*\n", { packages: ["packages/*", "apps/*"] }],
    ["a list at the key's indent", "packages:\n- packages/*\n- apps/*\nrest: 1\n", { packages: ["packages/*", "apps/*"], rest: "1" }],
    ["comments after values and keys", "packages: # all\n  - packages/* # libs\n  # note\n  - 'a # b' # c\n", { packages: ["packages/*", "a # b"] }],
    ["a # inside a plain scalar", "a: b#c\n", { a: "b#c" }],
    ["quoted keys", "\"packages\":\n  - x\n'catalog':\n  \"@s/a\": ^1.0.0\n", { packages: ["x"], catalog: { "@s/a": "^1.0.0" } }],
    ["flow collections over lines", "packages: [\n  \"packages/*\", # libs\n  '!x',\n]\ncatalog: { a: ^1.0.0, 'b': \">=1 <2\" }\n", { packages: ["packages/*", "!x"], catalog: { a: "^1.0.0", b: ">=1 <2" } }],
    ["flow braces inside quotes", "packages:\n  - \"{packages,apps}/*\"\n", { packages: ["{packages,apps}/*"] }],
    ["nested maps", "catalogs:\n  old: # legacy\n    react: ^17.0.0\n  new:\n    react: ^19.0.0\nx: y\n", { catalogs: { old: { react: "^17.0.0" }, new: { react: "^19.0.0" } }, x: "y" }],
    ["maps inside lists", "- a: 1\n  b: 2\n- - c\n  - d\n", [{ a: "1", b: "2" }, ["c", "d"]]],
    ["colons without a space", "catalog:\n  a: npm:b@1\n  c: https://x/y\n", { catalog: { a: "npm:b@1", c: "https://x/y" } }],
    ["quote escapes", "a: 'it''s'\nb: \"q\\\"\\u0040\\x2f\\\\\"\n", { a: "it's", b: 'q"@/\\' }],
    ["plain scalars over lines", "a: one\n  two # c\n  three\nb: x\n", { a: "one two three", b: "x" }],
    ["quoted scalars over lines", "a: 'one\n  two'\nb: x\n", { a: "one two", b: "x" }],
    ["anchors, aliases and tags", "a: &v ^1.0.0\nb: *v\nc: &m\n  d: !!str e\nf: *m\ng: [*v]\n", { a: "^1.0.0", b: "^1.0.0", c: { d: "e" }, f: { d: "e" }, g: ["^1.0.0"] }],
    ["empty values", "a:\nb: # none\nc:\n  d:\n", { a: "", b: "", c: { d: "" } }],
    ["keys after a block scalar", "note: |\n  packages:\n    - no\npackages:\n  - yes\n", { note: "", packages: ["yes"] }],
    ["CRLF, a byte order mark and document markers", "﻿%YAML 1.2\r\n---\r\na:\r\n  - b\r\n...\r\nc: d\r\n", { a: ["b"] }],
    ["nothing", "# only a comment\n", ""],
  ])("reads %s", (_label, source, expected) => {
    expect(plain(parseYaml(source))).toEqual(expected);
  });

  it("keeps __proto__ as an ordinary key", () => {
    const value = parseYaml("__proto__:\n  a: b\n");

    expect(value instanceof Map && plain(value.get("__proto__"))).toEqual({ a: "b" });
  });

  it.each(["a: [b", "a: {b: ", "a: 'b", "a: ]", "a: {b: c]", "- - -", ": : :", "a: *missing", "&x"])(
    "does not fail on malformed %s",
    (source) => {
      expect(() => parseYaml(source)).not.toThrow();
    }
  );
});
