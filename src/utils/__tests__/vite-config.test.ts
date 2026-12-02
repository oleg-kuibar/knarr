import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseAst } from "vite";
import { addKnarrVitePlugin, hasKnarrVitePlugin, isComplexConfig, removeFromViteConfig } from "../vite-config.js";

function pluginNames(source: string): string[] {
  const names: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, any>;
    if (record.type === "Property" && record.key?.name === "plugins" && record.value?.type === "ArrayExpression") {
      for (const element of record.value.elements) names.push(element?.callee?.name);
      return;
    }
    Object.values(record).forEach(visit);
  };
  visit(parseAst(source));
  return names;
}

function topLevelPlugins(source: string): string[][] {
  const program = parseAst(source) as any;
  const exported = program.body.find((node: any) => node.type === "ExportDefaultDeclaration")?.declaration;
  const object = exported?.type === "CallExpression" ? exported.arguments[0] : exported;
  return (object?.properties ?? [])
    .filter((property: any) => property.key?.name === "plugins")
    .map((property: any) =>
      property.value.type === "ArrayExpression"
        ? property.value.elements.map((element: any) => element?.callee?.name)
        : [property.value.type]
    );
}

function outsidePlugins(source: string): string {
  const program = parseAst(source) as any;
  const exported = program.body.find((node: any) => node.type === "ExportDefaultDeclaration")?.declaration;
  const plugins = exported.properties.find((property: any) => property.key?.name === "plugins").value;
  return source.slice(0, plugins.start) + "[]" + source.slice(plugins.end);
}

const installed = () => Promise.resolve(true);

const sveltekitScaffold = [
  "import { sveltekit } from '@sveltejs/kit/vite';",
  "import { defineConfig } from 'vite';",
  "",
  "export default defineConfig({",
  "\tplugins: [",
  "\t\tsveltekit({",
  "\t\t\tcompilerOptions: {",
  "\t\t\t\trunes: ({ filename }) => filename.split(/[/\\\\]/).includes('node_modules') ? undefined : true",
  "\t\t\t}",
  "\t\t}),",
  "\t],",
  "});",
  "",
].join("\n");

describe("vite config rewriting edge cases", () => {
  let dir: string;
  const configPath = () => join(dir, "vite.config.ts");

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "KNARR-vite-edge-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function add(content: string) {
    await writeFile(configPath(), content);
    const result = await addKnarrVitePlugin(configPath(), installed);
    return { result, out: await readFile(configPath(), "utf-8") };
  }

  async function remove(content: string) {
    await writeFile(configPath(), content);
    const result = await removeFromViteConfig(configPath());
    return { result, out: await readFile(configPath(), "utf-8") };
  }

  it("detects the plugin by either import name and reports unreadable files", async () => {
    await writeFile(configPath(), 'import knarr from "knarr/vite";\n');
    expect(await hasKnarrVitePlugin(configPath())).toEqual({ configured: true });
    await writeFile(configPath(), 'import knarr from "vite-plugin-knarr";\n');
    expect(await hasKnarrVitePlugin(configPath())).toEqual({ configured: true });
    await writeFile(configPath(), "export default {};\n");
    expect(await hasKnarrVitePlugin(configPath())).toEqual({ configured: false });
    expect(await hasKnarrVitePlugin(join(dir, "missing.ts"))).toEqual({ configured: false, error: "could not read config file" });
  });

  it("reports unreadable, already configured, and unrecognized configs without writing", async () => {
    expect(await addKnarrVitePlugin(join(dir, "missing.ts"), installed)).toEqual({ modified: false, error: "could not read config file" });
    const configured = 'import knarr from "knarr/vite";\nexport default { plugins: [knarr()] };\n';
    expect(await add(configured)).toEqual({ result: { modified: false }, out: configured });
    const factory = "module.exports = createConfig();\n";
    expect(await add(factory)).toEqual({ result: { modified: false, error: "unrecognized Vite config pattern" }, out: factory });
  });

  it("refuses complex configs with the reason", async () => {
    const cases: [string, string][] = [
      ["export default defineConfig({ plugins: [...shared, react()] });\n", "spread operator in plugins array"],
      ["export default defineConfig(async () => ({ plugins: [] }));\n", "async or merged config"],
      ["export default mergeConfig(base, { plugins: [] });\n", "async or merged config"],
      ["export default function () { return {}; }\n", "dynamic export (function)"],
    ];
    for (const [content, reason] of cases) {
      expect(await add(content)).toEqual({ result: { modified: false, error: `config too complex (${reason})` }, out: content });
    }
  });

  it("prepends the import to a config without imports and adds plugins to export default {}", async () => {
    const { out } = await add("export default {\n  base: '/app/',\n};\n");
    expect(out).toBe('import knarr from "knarr/vite";\n\nexport default {\n  plugins: [knarr()],\n  base: \'/app/\',\n};\n');
  });

  it("appends to plugins arrays whose entries hold nested brackets, strings and comments", async () => {
    const { out } = await add(
      [
        "import {",
        "  defineConfig,",
        '} from "vite"',
        "import react from '@vitejs/plugin-react'",
        "export default defineConfig({",
        "  plugins: [",
        '    react({ babel: { plugins: [["a", { b: "]" }]] } }), /* ] */',
        "    // ]",
        "  ],",
        "})",
        "",
      ].join("\n"),
    );
    expect(out).toContain("import react from '@vitejs/plugin-react'\nimport knarr from \"knarr/vite\";\n");
    expect(out).toContain('react({ babel: { plugins: [["a", { b: "]" }]] } }),');
    expect(pluginNames(out)).toEqual(["react", "knarr"]);
  });

  it("keeps the config valid when the last plugin has a trailing line comment", async () => {
    const { out } = await add('import react from "@vitejs/plugin-react";\nexport default {\n  plugins: [\n    react() // the app\n  ],\n};\n');
    expect(pluginNames(out)).toEqual(["react", "knarr"]);
  });

  it("splits plugin entries only at commas outside strings", async () => {
    const { out } = await add('export default {\n  plugins: [react({ jsxImportSource: "),(" }), vue()],\n};\n');
    expect(pluginNames(out)).toEqual(["react", "vue", "knarr"]);
    expect(out).toContain('react({ jsxImportSource: "),(" }),');
  });

  it("removes the plugin after an entry with a trailing comment, keeping the comment", async () => {
    const { out } = await remove(
      'import knarr from "knarr/vite";\nexport default {\n  plugins: [\n    react(), // the app\n    knarr(),\n  ],\n};\n',
    );
    expect(out).toBe("export default {\n  plugins: [\n    react(), // the app\n  ],\n};\n");
  });

  it.each([
    ["a commented-out plugin above it", "export default {\n  plugins: [\n    react(),\n    // legacy(),\n  ],\n};\n", "// legacy(),"],
    ["a block comment after the last plugin", "export default { plugins: [react() /* main */] };\n", "/* main */"],
  ])("keeps %s when add and then remove round-trip", async (_case, config, comment) => {
    const added = (await add(config)).out;
    expect(pluginNames(added)).toEqual(["react", "knarr"]);
    const { out } = await remove(added);
    expect(pluginNames(out)).toEqual(["react"]);
    expect(out).toContain(comment);
    expect(out).not.toContain("knarr");
  });

  it("adds to the real plugins array, not one in a comment above it", async () => {
    const { out } = await add("export default {\n  // plugins: [vue()],\n  plugins: [react()],\n};\n");
    expect(pluginNames(out)).toEqual(["react", "knarr"]);
    expect(out).toContain("// plugins: [vue()],");
  });

  it("adds knarr() to the top-level plugins array, not to css.postcss.plugins", async () => {
    const { out } = await add(
      [
        'import { defineConfig } from "vite";',
        "export default defineConfig({",
        "  css: { postcss: { plugins: [autoprefixer()] } },",
        "  plugins: [react()],",
        "});",
        "",
      ].join("\n"),
    );
    expect(topLevelPlugins(out)).toEqual([["react", "knarr"]]);
    expect(out).toContain("css: { postcss: { plugins: [autoprefixer()] } },");
  });

  it("adds a top-level plugins key when only a nested plugins array exists", async () => {
    const { out } = await add(
      'import { defineConfig } from "vite";\nexport default defineConfig({\n  css: { postcss: { plugins: [autoprefixer()] } },\n});\n',
    );
    expect(topLevelPlugins(out)).toEqual([["knarr"]]);
    expect(out).toContain("plugins: [autoprefixer()]");
  });

  it("refuses a plugins key that is not an array literal", async () => {
    const content = 'import { defineConfig } from "vite";\nconst shared = [];\nexport default defineConfig({\n  plugins: shared,\n});\n';
    expect(await add(content)).toEqual({
      result: { modified: false, error: "config too complex (plugins is not an array literal)" },
      out: content,
    });
  });

  it("keeps the knarr import above the config when a line comment holds an apostrophe", async () => {
    const { out } = await add(
      [
        'import { defineConfig } from "vite"',
        "import react from \"@vitejs/plugin-react\" // don't drop this",
        "export default defineConfig({",
        "  // it's the app",
        "  plugins: [react()],",
        '  base: "/app/"',
        "})",
        "",
      ].join("\n"),
    );
    expect(() => parseAst(out)).not.toThrow();
    expect(topLevelPlugins(out)).toEqual([["react", "knarr"]]);
    expect(out).toContain("import react from \"@vitejs/plugin-react\" // don't drop this\nimport knarr from \"knarr/vite\";\n");
  });

  it("finds the plugins array after a regex literal that contains a quote", async () => {
    const { out } = await add(
      [
        'import { defineConfig } from "vite";',
        "export default defineConfig({",
        "  server: {",
        "    proxy: {",
        '      "/api": { rewrite: (p) => p.replace(/\'/g, "") },',
        "    },",
        "  },",
        "  plugins: [react()],",
        "});",
        "",
      ].join("\n"),
    );
    expect(topLevelPlugins(out)).toEqual([["react", "knarr"]]);
  });

  it("adds and removes knarr() in a defineConfig callback config", async () => {
    const before = [
      'import { defineConfig } from "vite";',
      'import react from "@vitejs/plugin-react";',
      "",
      "export default defineConfig(({ mode }) => ({",
      "  plugins: [react()],",
      "  define: { MODE: JSON.stringify(mode) },",
      "}));",
      "",
    ].join("\n");

    const added = await add(before);
    expect(added.result).toEqual({ modified: true });
    expect(() => parseAst(added.out)).not.toThrow();
    expect(pluginNames(added.out)).toEqual(["react", "knarr"]);

    const { out } = await remove(added.out);
    expect(out).not.toContain("knarr");
    expect(() => parseAst(out)).not.toThrow();
    expect(out).toContain("plugins: [\n    react(),\n  ],");
    expect(out).toContain("define: { MODE: JSON.stringify(mode) },");
  });

  it.each([
    [
      "a generic defineConfig<UserConfig>()",
      'import { defineConfig } from "vite";\nimport react from "@vitejs/plugin-react";\n\nexport default defineConfig<UserConfig>({ plugins: [react()] });\n',
    ],
    [
      "a block-body callback that returns the config",
      [
        'import { defineConfig, loadEnv } from "vite";',
        'import react from "@vitejs/plugin-react";',
        "",
        "export default defineConfig(({ mode }) => {",
        "  const env = loadEnv(mode, process.cwd(), '');",
        "  const proxy = () => { return { target: env.API } };",
        "  return {",
        "    plugins: [react()],",
        "    define: { __APP_ENV__: JSON.stringify(env.APP_ENV) },",
        "  };",
        "});",
        "",
      ].join("\n"),
    ],
  ])("adds and removes knarr() in %s", async (_case, before) => {
    const added = await add(before);
    expect(added.result).toEqual({ modified: true });
    expect(() => parseAst(added.out)).not.toThrow();
    expect(pluginNames(added.out)).toEqual(["react", "knarr"]);

    const { result, out } = await remove(added.out);
    expect(result).toEqual({ modified: true });
    expect(() => parseAst(out)).not.toThrow();
    expect(pluginNames(out)).toEqual(["react"]);
    expect(out).not.toContain("knarr");
  });

  it.each([
    "export default defineConfig(({ command }) => {\n  if (command === 'serve') return { plugins: [] };\n  return { plugins: [react()] };\n});\n",
    "export default defineConfig(() => {\n  const shared = { plugins: [react()] };\n  return shared;\n});\n",
  ])("refuses a block-body callback without exactly one returned object: %s", async (content) => {
    expect(await add(content)).toEqual({ result: { modified: false, error: "unrecognized Vite config pattern" }, out: content });
  });

  it.each([
    ["a shorthand plugins key", "const plugins = [react()];\nexport default defineConfig({ plugins, server: {} });\n", "plugins is a shorthand property"],
    ["a spread of a shared config", "export default defineConfig({ ...shared, server: {} });\n", "the config object has a spread"],
  ])("refuses %s instead of adding a plugins key it would override", async (_case, content, reason) => {
    expect(await add(content)).toEqual({ result: { modified: false, error: `config too complex (${reason})` }, out: content });
  });

  it("finds a plugins key after a value that is a plugins identifier", async () => {
    const { out } = await add("export default defineConfig({ server: plugins, plugins: [react()] });\n");
    expect(topLevelPlugins(out)).toEqual([["react", "knarr"]]);
  });

  it("refuses a quoted plugins key instead of adding a second one", async () => {
    const content = 'export default {\n  "plugins": [react()],\n};\n';
    expect(await add(content)).toEqual({
      result: { modified: false, error: "config too complex (plugins is a quoted key)" },
      out: content,
    });
  });

  it("refuses a config with an unterminated string", async () => {
    const content = 'export default {\n  base: "/app/,\n  plugins: [],\n};\n';
    expect(await add(content)).toEqual({
      result: { modified: false, error: "config too complex (unterminated string, comment or bracket)" },
      out: content,
    });
  });

  it("leaves the config untouched when the plugins array cannot be found on remove", async () => {
    const content = 'import knarr from "knarr/vite";\nexport default createConfig({ plugins: [knarr()] });\n';
    expect(await remove(content)).toEqual({
      result: { modified: false, error: "could not find the plugins array" },
      out: content,
    });
  });

  it.each([
    ["a line comment", "react(),\n    // link local packages\n    knarr(),"],
    ["a block comment", "react(), /* local */ knarr()"],
  ])("removes a plugin call that follows %s", async (_case, items) => {
    const { out } = await remove(`import knarr from "knarr/vite";\nexport default {\n  plugins: [\n    ${items}\n  ],\n};\n`);
    expect(pluginNames(out)).toEqual(["react"]);
    expect(out).not.toContain("knarr");
  });

  it("removes the import and the plugin call, keeping other plugins", async () => {
    const { result, out } = await remove(
      'import react from "@vitejs/plugin-react";\nimport knarr from "knarr/vite";\n\nexport default {\n  plugins: [react(), knarr()],\n};\n',
    );
    expect(result).toEqual({ modified: true });
    expect(out).toBe('import react from "@vitejs/plugin-react";\n\nexport default {\n  plugins: [react()],\n};\n');
  });

  it("removes a lone plugin call to an empty array", async () => {
    const { out } = await remove("import knarr from 'knarr/vite'\nexport default { plugins: [knarr({ verbose: true })] }\n");
    expect(out).toBe("export default { plugins: [] }\n");
  });

  it("leaves configs without the plugin, or that only mention it, untouched", async () => {
    expect(await removeFromViteConfig(join(dir, "missing.ts"))).toEqual({ modified: false });
    const plain = "export default { plugins: [react()] };\n";
    expect(await remove(plain)).toEqual({ result: { modified: false }, out: plain });
    const mention = '// see knarr/vite docs\nexport default { plugins: [react()] };\n';
    expect(await remove(mention)).toEqual({ result: { modified: false }, out: mention });
  });

  it("adds and removes knarr() in the SvelteKit scaffold, whose runes option holds a ternary", async () => {
    const added = await add(sveltekitScaffold);
    expect(added.result).toEqual({ modified: true });
    expect(pluginNames(added.out)).toEqual(["sveltekit", "knarr"]);

    expect(await remove(added.out)).toEqual({ result: { modified: true }, out: sveltekitScaffold });
  });

  it("adds knarr() when a build option holds a ternary", async () => {
    const { result, out } = await add(
      'import { defineConfig } from "vite";\nexport default defineConfig({\n  build: { sourcemap: process.env.CI ? false : true },\n  plugins: [react()],\n});\n',
    );
    expect(result).toEqual({ modified: true });
    expect(topLevelPlugins(out)).toEqual([["react", "knarr"]]);
  });

  it("removes a knarr() line without reflowing the multi-line plugins array around it", async () => {
    const withKnarr = sveltekitScaffold
      .replace("from 'vite';\n", "from 'vite';\nimport knarr from \"knarr/vite\";\n")
      .replace("\tplugins: [\n", "\tplugins: [\n\t\tknarr(),\n");
    expect(await remove(withKnarr)).toEqual({ result: { modified: true }, out: sveltekitScaffold });
  });

  it.each([
    ["first", "[knarr(), react()]"],
    ["last", "[react(), knarr()]"],
    ["only", "[knarr()]"],
  ])("removes an inline knarr() entry that comes %s, leaving the rest of the line", async (_case, plugins) => {
    const { out } = await remove(`import knarr from "knarr/vite";\nexport default { base: "/", plugins: ${plugins} };\n`);
    expect(out).toBe(`export default { base: "/", plugins: ${plugins === "[knarr()]" ? "[]" : "[react()]"} };\n`);
  });

  it("refuses to remove from a config that add refuses, leaving it untouched", async () => {
    const content = 'import knarr from "knarr/vite";\nexport default mergeConfig(base, defineConfig({\n  plugins: [\n    knarr(),\n  ],\n}));\n';
    expect(await remove(content)).toEqual({
      result: { modified: false, error: "config too complex (async or merged config)" },
      out: content,
    });
  });

  it("round-trips add then remove to a fixed point that keeps every byte outside the plugins array (property)", async () => {
    await fc.assert(
      fc.asyncProperty(config, async (c) => {
        const before = render(c, callsOf(c));
        const once = (await remove((await add(before)).out)).out;
        expect(outsidePlugins(once)).toBe(outsidePlugins(before));
        expect(topLevelPlugins(once)).toEqual([namesOf(c)]);
        expect((await remove((await add(once)).out)).out).toBe(once);
      }),
      { numRuns: 200 }
    );
  });

  it("adds knarr() to the real plugins array of any commented config (property)", async () => {
    await fc.assert(
      fc.asyncProperty(config, async (c) => {
        const { result, out } = await add(render(c, callsOf(c)));
        expect(result).toEqual({ modified: true });
        expect(() => parseAst(out)).not.toThrow();
        expect(topLevelPlugins(out)).toEqual([[...namesOf(c), "knarr"]]);
      }),
      { numRuns: 300 }
    );
  });

  it("removes knarr() and its import from any position of any commented config (property)", async () => {
    await fc.assert(
      fc.asyncProperty(config, fc.nat(), async (c, at) => {
        const calls = callsOf(c);
        calls.splice(at % (calls.length + 1), 0, "knarr()");
        const { result, out } = await remove(render(c, calls, 'import knarr from "knarr/vite";\n'));
        expect(result).toEqual({ modified: true });
        expect(() => parseAst(out)).not.toThrow();
        expect(topLevelPlugins(out)).toEqual([namesOf(c)]);
        expect(out).not.toContain("knarr");
      }),
      { numRuns: 300 }
    );
  });
});

const config = fc.record({
  plugins: fc.array(
    fc.record({
      name: fc.constantFrom("react", "vue", "svgr", "legacy"),
      arg: fc.constantFrom("", '"a),b"', '{ x: [1, "]"] }', "'//'", "`/* ${1} */`", '{ s: "/*" }'),
    }),
    { minLength: 1, maxLength: 4 }
  ),
  separator: fc.constantFrom(", ", ",\n    ", ", // note\n    ", ", /* c */ ", ",\n    // plugins: [x()],\n    ", ",\n    /* a, b */\n    "),
  lead: fc.constantFrom("", "// first\n    ", "/* first */ "),
  tail: fc.constantFrom("", ",", " // last", ",\n    // end"),
  above: fc.constantFrom(
    "",
    "  // plugins: [vue()],\n",
    "  /* plugins: [ */\n",
    "  // don't touch\n",
    "  /* it's fine: 'a' */\n"
  ),
  before: fc.constantFrom(
    "",
    "  base: '/app/',\n",
    "  define: { RE: /'/g },\n",
    "  css: { postcss: { plugins: [autoprefixer()] } },\n",
    '  server: { host: "don\'t" },\n',
    '  resolve: { alias: { "@": "/src" } },\n'
  ),
  after: fc.constantFrom("", '  base: "/app/",\n', '  base: "/app/"\n'),
  imports: fc.constantFrom(
    "",
    "import react from \"@vitejs/plugin-react\" // don't drop\n",
    "import react from '@vitejs/plugin-react'\n"
  ),
});

type Config = typeof config extends fc.Arbitrary<infer T> ? T : never;

function render(
  { separator, lead, tail, above, before, after, imports }: Config,
  calls: string[],
  header = ""
): string {
  return `${header}${imports}export default {\n${above}${before}  plugins: [\n    ${lead}${calls.join(separator)}${tail}\n  ],\n${after}};\n`;
}

const callsOf = (c: Config) => c.plugins.map((p) => `${p.name}(${p.arg})`);
const namesOf = (c: Config) => c.plugins.map((p) => p.name);

describe("isComplexConfig", () => {
  it("ignores question marks in strings inside defineConfig", () => {
    expect(
      isComplexConfig('export default defineConfig({ server: { proxy: "https://example.test?a=1" } })')
    ).toEqual({ complex: false });
  });

  it("ignores optional chaining inside defineConfig", () => {
    expect(
      isComplexConfig("export default defineConfig({ base: env?.PUBLIC_URL })")
    ).toEqual({ complex: false });
  });

  it("ignores nullish coalescing inside defineConfig", () => {
    expect(
      isComplexConfig("export default defineConfig({ server: { port: process.env.PORT ?? 3000 } })")
    ).toEqual({ complex: false });
  });

  it("ignores question marks in line comments inside defineConfig", () => {
    expect(
      isComplexConfig("export default defineConfig({\n  // is this needed?\n  plugins: []\n})")
    ).toEqual({ complex: false });
  });

  it.each([
    ["the defineConfig argument", "export default defineConfig(isDev ? { plugins: [] } : {})"],
    ["a defineConfig callback body", "export default defineConfig(({ mode }) => mode === 'dev' ? dev : prod)"],
    ["the exported expression", "const devConfig = { plugins: [] };\nexport default isDev ? devConfig : {};\n"],
  ])("refuses a ternary that selects %s", (_case, content) => {
    expect(isComplexConfig(content)).toEqual({ complex: true, reason: "conditional defineConfig" });
  });

  it.each([
    ["a nested option", "export default defineConfig({ build: { sourcemap: process.env.CI ? false : true } })"],
    ["a plugin callback", "export default defineConfig({ plugins: [svelte({ runes: (f) => f.includes('x') ? undefined : true })] })"],
    ["a regex", "export default defineConfig({ test: { include: [/a?b/] } })"],
    ["a block comment", "export default defineConfig(/* dev ? a : b */ { plugins: [] })"],
    ["an optional call", "export default defineConfig(base?.() ?? {})"],
  ])("accepts a question mark in %s", (_case, content) => {
    expect(isComplexConfig(content)).toEqual({ complex: false });
  });

  it("only scans actual defineConfig calls", () => {
    expect(
      isComplexConfig("const myDefineConfig = () => condition ? a : b;\nexport default defineConfig({ plugins: [] })")
    ).toEqual({ complex: false });
  });
});

describe("addKnarrVitePlugin", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "KNARR-vite-config-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function rewrite(content: string): Promise<string> {
    const configPath = join(dir, "vite.config.js");
    await writeFile(configPath, content);
    const result = await addKnarrVitePlugin(configPath, installed);
    expect(result).toEqual({ modified: true });
    return readFile(configPath, "utf-8");
  }

  it("installs knarr only for a config it will edit, and leaves the config alone when the install fails", async () => {
    const configPath = join(dir, "vite.config.js");
    const content = "export default { plugins: [] };\n";
    await writeFile(configPath, content);
    const calls: string[] = [];
    const failing = () => {
      calls.push("install");
      return Promise.resolve(false);
    };

    expect(await addKnarrVitePlugin(configPath, failing)).toEqual({ modified: false, error: "knarr is not installed" });
    expect(await readFile(configPath, "utf-8")).toBe(content);

    await writeFile(configPath, "export default function config() {\n  return {};\n}\n");
    expect((await addKnarrVitePlugin(configPath, failing)).error).toContain("config too complex");
    expect(calls).toEqual(["install"]);
  });

  it("formats an empty defineConfig({}) cleanly", async () => {
    const out = await rewrite('import { defineConfig } from "vite";\nexport default defineConfig({});\n');
    expect(out).toBe(
      'import { defineConfig } from "vite";\nimport knarr from "knarr/vite";\nexport default defineConfig({\n  plugins: [knarr()],\n});\n'
    );
  });

  it("adds plugins to a non-empty config without touching other keys", async () => {
    const out = await rewrite(
      'import { defineConfig } from "vite";\nexport default defineConfig({\n  server: { port: 3000 },\n});\n'
    );
    expect(out).toContain("defineConfig({\n  plugins: [knarr()],\n  server: { port: 3000 },\n});");
  });

  it("keeps plugin entries on consecutive lines when the config has blank lines", async () => {
    const out = await rewrite(
      'import { defineConfig } from "vite";\n\nexport default defineConfig({\n\n  plugins: [react(), tailwindcss()],\n});\n'
    );
    expect(out).toContain("plugins: [\n    react(),\n    tailwindcss(),\n    knarr(),\n  ],");
  });
});

describe("a config that already uses the name knarr", () => {
  let dir: string;
  let config: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "knarr-vite-name-"));
    config = join(dir, "vite.config.ts");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it.each([
    ["a default import from another path", `import knarr from "../tools/plugin.js";
export default { plugins: [knarr()] };
`],
    ["a named import", `import { knarr } from "./plugins.js";
export default { plugins: [knarr()] };
`],
    ["a constant", `const knarr = () => ({ name: "k" });
export default { plugins: [knarr()] };
`],
  ])("is left alone when it is %s", async (_case, source) => {
    await writeFile(config, source);

    const result = await addKnarrVitePlugin(config, installed);

    expect(result).toEqual({ modified: false, error: "the config already uses the name `knarr`" });
    expect(await readFile(config, "utf-8")).toBe(source);
  });

  it("is rewritten when knarr is only in a string, a comment, a key or a longer name", async () => {
    await writeFile(config, `import myknarr from "knarr-theme";
// knarr
export default { define: { knarr: "1", x: cfg.knarr }, plugins: [myknarr()] };
`);

    expect(await addKnarrVitePlugin(config, installed)).toEqual({ modified: true });
    expect(pluginNames(await readFile(config, "utf-8"))).toEqual(["myknarr", "knarr"]);
  });
});
