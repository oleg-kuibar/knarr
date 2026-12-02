import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import doctorCommand from "../commands/doctor.js";
import { publish } from "../core/publisher.js";
import { exists } from "../utils/fs.js";
import { LEGACY_POSTINSTALL_RESTORE_COMMAND } from "../utils/init-helpers.js";
import { KNARR_VERSION } from "../utils/version.js";
import { breakInstalledCopy, createSandbox, destroySandbox, linkLib, linkLibWithCli, readJson, readRegistry, runCli, writeJson, writeRegistry, type Sandbox } from "./helpers/cli.js";

let sb: Sandbox;

beforeEach(async () => {
  sb = await createSandbox();
});

afterEach(async () => {
  await destroySandbox(sb);
});

interface Check {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  fixable: boolean;
  fixed: boolean;
  fixes: string[];
  unfixableReason: string | null;
}

const installed = () => join(sb.consumer, "node_modules", "test-lib");
const consumerPkg = () => join(sb.consumer, "package.json");

function expectFixableMeansNoReason(checks: Check[]): void {
  for (const check of checks) {
    if (check.status === "pass") continue;
    expect(
      check.fixable,
      `${check.name} must carry an unfixableReason exactly when it is not fixable`
    ).toBe(check.unfixableReason === null);
  }
}

async function doctor(args: string[] = [], flags: string[] = ["--json"], cwd: string = sb.consumer) {
  const run = await runCli(doctorCommand, args, { cwd, flags });
  const checks: Check[] = run.json.results;
  expectFixableMeansNoReason(checks);
  const unresolved = checks.some((c) => c.status === "fail" && !c.fixed);
  expect(run.exitCode).toBe(unresolved ? 1 : undefined);
  const find = (name: string) => {
    const found = checks.find((c) => c.name === name);
    if (!found) throw new Error(`no check named ${name}: ${checks.map((c) => c.name).join(", ")}`);
    return found;
  };
  return { json: run.json, find };
}

async function setPostinstall(postinstall: string, extra: object = {}): Promise<void> {
  await writeJson(consumerPkg(), { name: "test-app", version: "1.0.0", scripts: { postinstall }, ...extra });
}

describe("knarr doctor", () => {
  it("warns about a project that Knarr has never touched", async () => {
    const { json, find } = await doctor();
    expect(json).toMatchObject({ failureCount: 0, fixedCount: 0, plannedFixCount: 0, dryRun: false });
    expect(find("Store directory")).toMatchObject({ status: "warn" });
    expect(find("Global registry")).toMatchObject({ status: "warn" });
    expect(find("Consumer state")).toMatchObject({ status: "warn", fixable: true, message: "No .knarr/state.json found." });
    expect(find("Package manager")).toMatchObject({ status: "pass", message: "npm" });
    expect(find("Bundler")).toMatchObject({ status: "warn" });
    expect(find(".gitignore")).toMatchObject({ status: "warn", fixable: true });
    expect(find("Postinstall restore")).toMatchObject({ status: "warn", message: "postinstall restore hook is missing." });
    expect(find("Node.js version")).toMatchObject({ status: "pass" });
  });

  it("repairs consumer setup with --fix", async () => {
    const { json, find } = await doctor(["--fix"]);
    expect(json.fixedCount).toBe(3);
    expect(find("Consumer state").fixes).toEqual(["create .knarr/state.json"]);
    expect(find(".gitignore").fixes).toEqual(["add .knarr/ to .gitignore"]);
    expect(find("Postinstall restore").fixes).toEqual(["add postinstall restore hook to package.json"]);

    expect((await readJson(join(sb.consumer, ".knarr", "state.json"))).packageManager).toBe("npm");
    expect(await readFile(join(sb.consumer, ".gitignore"), "utf-8")).toContain(".knarr/");
    expect((await readJson(consumerPkg())).scripts.postinstall).toContain(".knarr/restore.cjs");

    const again = await doctor();
    expect(again.find(".gitignore")).toMatchObject({ status: "pass" });
    expect(again.find("Consumer state")).toMatchObject({ status: "warn", message: expect.stringContaining("No packages linked") });
  });

  it("plans fixes under --dry-run without writing", async () => {
    const { json, find } = await doctor(["--fix"], ["--json", "--dry-run"]);
    expect(json).toMatchObject({ dryRun: true, fixedCount: 0, plannedFixCount: 3 });
    expect(find(".gitignore").fixes).toEqual(["Would add .knarr/ to .gitignore"]);
    expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
    expect(await exists(join(sb.consumer, ".gitignore"))).toBe(false);
    expect((await readJson(consumerPkg())).scripts).toBeUndefined();

    const human = await runCli(doctorCommand, ["--fix"], { cwd: sb.consumer, flags: ["--dry-run"] });
    expect(human.stdout).toContain("PLAN");
    expect(human.stdout).toContain("3 fix(es) would be applied");
    expect(human.stdout).toContain("[dry-run]");
    expect(await exists(join(sb.consumer, ".gitignore"))).toBe(false);
  });

  it("passes every check for a healthy linked project", async () => {
    await linkLib(sb);
    const { json, find } = await doctor();
    expect(json.failureCount).toBe(0);
    expect(find("Store directory")).toMatchObject({ status: "pass", message: expect.stringContaining("1 entries") });
    expect(find("Global registry")).toMatchObject({ status: "pass", message: "1 packages, 1 consumer registrations" });
    expect(find("Consumer state")).toMatchObject({ status: "pass", message: "1 linked package(s)" });
    expect(find("Store: test-lib")).toMatchObject({ status: "pass", message: "test-lib@1.0.0 in sync" });
    expect(find("node_modules: test-lib")).toMatchObject({ status: "pass", message: "present" });
    expect(find(".gitignore")).toMatchObject({ status: "pass" });
    expect(find("Postinstall restore")).toMatchObject({ status: "pass" });
    expect(json.results.some((c: Check) => c.name === "Stale registry entries")).toBe(false);
  });

  it("flags store and node_modules drift for a linked package", async () => {
    await linkLib(sb);
    await writeFile(join(sb.lib, "dist", "index.js"), 'module.exports = "v2";');
    await publish(sb.lib);
    await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "0.9.0" });

    const drift = await doctor();
    expect(drift.find("Store: test-lib")).toMatchObject({ status: "warn", message: expect.stringContaining("newer content") });
    expect(drift.find("node_modules: test-lib")).toMatchObject({ status: "warn", message: expect.stringContaining("v0.9.0") });

    await writeJson(join(installed(), "package.json"), { name: "impostor", version: "1.0.0" });
    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({
      status: "fail",
      message: expect.stringContaining('"impostor"'),
    });

    await writeFile(join(installed(), "package.json"), "{not json");
    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({ status: "pass" });

    await rm(installed(), { recursive: true, force: true });
    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({
      status: "fail",
      message: "Missing from node_modules. Run 'knarr restore'.",
    });
  });

  it("fails a copy with deleted or modified files", async () => {
    await linkLibWithCli(sb);
    await breakInstalledCopy(sb);
    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({
      status: "fail",
      message:
        "Copy differs from the store: 1 missing (dist/index.js), 1 modified (dist/cli.js). Run 'knarr restore'.",
    });
  });

  it("names the other package that owns a link made before the injected marker", async () => {
    await linkLib(sb);
    const statePath = join(sb.consumer, ".knarr", "state.json");
    const state = await readJson(statePath);
    delete state.links["test-lib"].marked;
    await writeJson(statePath, state);
    await writeJson(join(installed(), "package.json"), { name: "other", version: "1.0.0" });

    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({
      status: "fail",
      message: `node_modules target contains package "other". Run your package manager install, then 'knarr restore'.`,
      unfixableReason: `Another package owns that directory, and Knarr will not overwrite "other".`,
    });
  });

  it("fails a copy the package manager replaced", async () => {
    await linkLib(sb);
    await rm(installed(), { recursive: true, force: true });
    await mkdir(installed(), { recursive: true });
    await writeJson(join(installed(), "package.json"), { name: "test-lib", version: "1.0.0" });
    expect((await doctor()).find("node_modules: test-lib")).toMatchObject({
      status: "fail",
      message: "The package manager replaced Knarr's copy. Run 'knarr restore'.",
    });
  });

  it("fails a link whose store entry is gone", async () => {
    await linkLib(sb);
    for (const entry of await readdir(join(sb.home, "store"))) {
      await rm(join(sb.home, "store", entry), { recursive: true, force: true });
    }
    const { json, find } = await doctor();
    expect(find("Store: test-lib")).toMatchObject({ status: "fail", message: expect.stringContaining("Re-publish") });
    expect(json.failureCount).toBeGreaterThan(0);

    const human = await runCli(doctorCommand, [], { cwd: sb.consumer, flags: [] });
    expect(human.stdout).toMatch(/FAIL.*Store: test-lib/);
    expect(human.stderr).toContain("issue(s) found that need attention");
    expect(human.exitCode).toBe(1);
  });

  it("reports a corrupt global registry without touching it", async () => {
    await writeFile(join(sb.home, "consumers.json"), "{not json");
    const { find } = await doctor(["--fix"]);
    expect(find("Global registry")).toMatchObject({ status: "fail", fixable: false });
    expect(find("Global registry").unfixableReason).toBeTruthy();
    expect(await readFile(join(sb.home, "consumers.json"), "utf-8")).toBe("{not json");
  });

  it("finds stale registry entries and removes them with --fix", async () => {
    await linkLib(sb);
    const unlinked = join(sb.home, "unlinked-app");
    const unreadable = join(sb.home, "unreadable-app");
    await mkdir(join(unlinked, ".knarr"), { recursive: true });
    await writeJson(join(unlinked, ".knarr", "state.json"), { version: "1", links: {} });
    await mkdir(join(unreadable, ".knarr"), { recursive: true });
    await writeFile(join(unreadable, ".knarr", "state.json"), "{not json");
    const registry = await readRegistry(sb.home);
    const registered = registry["test-lib"]?.[0] ?? "";
    registry["test-lib"]?.push(join(sb.home, "deleted-app"), unlinked, unreadable);
    await writeRegistry(sb.home, registry);

    const before = await doctor();
    expect(before.find("Stale registry entries")).toMatchObject({
      status: "warn",
      fixable: true,
      message: "2 stale consumer registration(s) found; 1 unreadable state file(s) skipped",
    });

    const fixed = await doctor(["--fix"]);
    expect(fixed.find("Stale registry entries").fixes).toEqual(["remove 2 stale consumer registration(s)"]);
    const remaining = (await readRegistry(sb.home))["test-lib"] ?? [];
    expect(remaining.map((p) => p.replace(/\\/g, "/"))).toEqual(
      [registered, unreadable].map((p) => p.replace(/\\/g, "/"))
    );
  });

  it("reports a .knarr file as unfixable", async () => {
    await writeFile(join(sb.consumer, ".knarr"), "oops");
    expect((await doctor()).find("Consumer state")).toMatchObject({ status: "fail", fixable: false });
  });

  it("refuses to repair when .knarr is a file", async () => {
    await writeFile(join(sb.consumer, ".knarr"), "oops");
    const { find } = await doctor(["--fix"]);
    expect(find("Consumer state")).toMatchObject({
      status: "fail",
      fixable: false,
      unfixableReason: expect.stringContaining("knarr init"),
    });
    expect(find("Postinstall restore")).toMatchObject({
      fixable: false,
      fixed: false,
      unfixableReason: expect.stringContaining("knarr init"),
    });
    expect(await readFile(join(sb.consumer, ".knarr"), "utf-8")).toBe("oops");
  });

  it("refuses to repair when .knarr is a link to a deleted directory", async () => {
    const gone = join(sb.home, "gone");
    await mkdir(gone);
    await symlink(gone, join(sb.consumer, ".knarr"), "junction");
    await rm(gone, { recursive: true });
    const { find } = await doctor(["--fix"]);
    expect(find("Consumer state")).toMatchObject({ status: "fail", fixable: false });
    expect((await lstat(join(sb.consumer, ".knarr"))).isSymbolicLink()).toBe(true);
  });

  it("refuses to rebuild corrupt consumer state", async () => {
    await linkLib(sb);
    await writeFile(join(sb.consumer, ".knarr", "state.json"), "{not json");
    const { find } = await doctor(["--fix"]);
    expect(find("Consumer state")).toMatchObject({ status: "fail", fixable: false });
    expect(await readFile(join(sb.consumer, ".knarr", "state.json"), "utf-8")).toBe("{not json");
  });

  it("blocks consumer fixes in a Yarn PnP project", async () => {
    await rm(join(sb.consumer, "package-lock.json"));
    await writeFile(join(sb.consumer, "yarn.lock"), "");
    await writeFile(join(sb.consumer, ".yarnrc.yml"), "nodeLinker: pnp\n");
    await writeJson(consumerPkg(), { name: "test-app", version: "1.0.0", packageManager: "yarn@4.5.0" });

    const { json, find } = await doctor(["--fix"]);
    expect(find("Package manager").message).toBe("yarn");
    expect(find("Yarn linker").status).not.toBe("pass");
    for (const name of ["Consumer state", ".gitignore", "Postinstall restore"]) {
      expect(find(name)).toMatchObject({ fixable: false, fixed: false, unfixableReason: expect.stringContaining("Yarn PnP") });
    }
    expect(json.fixedCount).toBe(0);
    expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
  });

  it("adds the missing Vite plugin with --fix", async () => {
    const config = join(sb.consumer, "vite.config.ts");
    await writeFile(config, 'import { defineConfig } from "vite";\nexport default defineConfig({});\n');
    await writeJson(consumerPkg(), { ...(await readJson(consumerPkg())), devDependencies: { knarr: KNARR_VERSION } });
    await mkdir(join(sb.consumer, "node_modules", "knarr"), { recursive: true });
    await writeJson(join(sb.consumer, "node_modules", "knarr", "package.json"), { name: "knarr", version: KNARR_VERSION });

    const before = await doctor();
    expect(before.find("Bundler").message).toContain("vite");
    expect(before.find("Vite integration")).toMatchObject({ status: "warn", fixable: true });

    const fixed = await doctor(["--fix"]);
    expect(fixed.find("Vite integration").fixes).toEqual(["add Knarr Vite plugin to vite.config.ts"]);
    expect(await readFile(config, "utf-8")).toContain("knarr/vite");

    expect((await doctor()).find("Vite integration")).toMatchObject({ status: "pass" });
  });

  it("leaves the Vite config alone and gives the install command when knarr is not installed", async () => {
    const config = join(sb.consumer, "vite.config.ts");
    const content = 'import { defineConfig } from "vite";\nexport default defineConfig({});\n';
    await writeFile(config, content);

    const { json, find } = await doctor(["--fix"]);
    expect(find("Vite integration")).toMatchObject({ status: "warn", fixed: false });
    expect(find("Vite integration").unfixableReason).toContain(`knarr@${KNARR_VERSION}`);
    expect(find("Vite integration").unfixableReason).toContain("'knarr restore', then re-run 'knarr doctor --fix'");
    expect(json.failureCount).toBe(0);
    expect(await readFile(config, "utf-8")).toBe(content);
    expect(await exists(join(sb.consumer, "node_modules", "knarr"))).toBe(false);
  });

  it("names Astro and gives the manual Vite plugin edit it will not make", async () => {
    const config = join(sb.consumer, "astro.config.mjs");
    const content = 'import { defineConfig } from "astro/config";\nexport default defineConfig({});\n';
    await writeFile(config, content);

    const { find } = await doctor(["--fix"]);
    expect(find("Bundler").message).toContain("astro");
    expect(find("Vite integration")).toMatchObject({
      status: "warn",
      fixable: false,
      message: expect.stringContaining("vite: { plugins: [knarr()] }"),
      unfixableReason: expect.stringContaining("astro.config.mjs"),
    });
    expect(await readFile(config, "utf-8")).toBe(content);

    await writeFile(config, `import knarr from "knarr/vite";\n${content}`);
    expect((await doctor()).find("Vite integration")).toMatchObject({ status: "pass" });
  });

  it.each(["webpack.config.js", "rspack.config.js"])("asks for the webpack plugin in %s", async (file) => {
    const config = join(sb.consumer, file);
    await writeFile(config, "module.exports = {};\n");

    const { find } = await doctor(["--fix"]);
    expect(find("Webpack integration")).toMatchObject({
      status: "warn",
      fixable: false,
      message: expect.stringContaining("new KnarrWebpackPlugin()"),
      unfixableReason: expect.stringContaining(file),
    });

    await writeFile(config, 'require("knarr/webpack");\n');
    expect((await doctor()).find("Webpack integration")).toMatchObject({ status: "pass" });
  });

  it("adds linked packages to Next.js transpilePackages with --fix", async () => {
    await linkLib(sb);
    const config = join(sb.consumer, "next.config.js");
    await writeFile(config, "module.exports = {\n  reactStrictMode: true,\n};\n");

    expect((await doctor()).find("Next.js integration: test-lib")).toMatchObject({ status: "warn", fixable: true });

    const fixed = await doctor(["--fix"]);
    expect(fixed.find("Next.js integration: test-lib").fixes).toEqual([
      "add test-lib to transpilePackages in next.config.js",
    ]);
    expect(await readFile(config, "utf-8")).toContain("test-lib");

    expect((await doctor()).find("Next.js integration: test-lib")).toMatchObject({ status: "pass" });
  });

  it("rewrites a missing .knarr/restore.cjs with --fix", async () => {
    await linkLib(sb);
    await rm(join(sb.consumer, ".knarr", "restore.cjs"));
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "warn", fixable: true });

    const fixed = await doctor(["--fix"]);
    expect(fixed.find("Postinstall restore").fixes).toEqual(["write .knarr/restore.cjs"]);
    expect(await exists(join(sb.consumer, ".knarr", "restore.cjs"))).toBe(true);
  });

  it("accepts knarr restore when knarr can be found", async () => {
    await setPostinstall("npx knarr restore");
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "pass" });

    await setPostinstall("knarr restore", { devDependencies: { knarr: "^0.3.0" } });
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "pass" });

    await setPostinstall("knarr restore");
    await mkdir(join(sb.consumer, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(sb.consumer, "node_modules", ".bin", "knarr.cmd"), "");
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "pass" });
  });

  it("upgrades the legacy knarr restore hook with --fix", async () => {
    await setPostinstall(LEGACY_POSTINSTALL_RESTORE_COMMAND);
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "warn", fixable: true });

    const fixed = await doctor(["--fix"]);
    expect(fixed.find("Postinstall restore").fixed).toBe(true);
    const postinstall: string = (await readJson(consumerPkg())).scripts.postinstall;
    expect(postinstall).toContain(".knarr/restore.cjs");
    expect(postinstall).not.toContain("knarr restore --silent");
  });

  it("leaves postinstall scripts it cannot safely rewrite", async () => {
    await setPostinstall("knarr restore && echo done");
    expect((await doctor(["--fix"])).find("Postinstall restore")).toMatchObject({
      status: "warn",
      fixable: false,
      unfixableReason: expect.stringContaining("devDependency"),
    });

    await setPostinstall("echo hi");
    expect((await doctor(["--fix"])).find("Postinstall restore")).toMatchObject({
      status: "warn",
      fixable: false,
      message: "postinstall exists but does not run knarr restore.",
    });
    expect((await readJson(consumerPkg())).scripts.postinstall).toBe("echo hi");

    await rm(consumerPkg());
    expect((await doctor()).find("Postinstall restore")).toMatchObject({ status: "warn", message: "No package.json found." });
  });

  it("refuses to set up a directory that has no package.json", async () => {
    const bare = join(sb.home, "not-a-project");
    await mkdir(bare);

    const { json, find } = await doctor(["--fix"], ["--json"], bare);
    for (const name of ["Consumer state", ".gitignore", "Postinstall restore"]) {
      expect(find(name)).toMatchObject({
        fixable: false,
        fixed: false,
        unfixableReason: expect.stringContaining("package.json"),
      });
    }
    expect(json.fixedCount).toBe(0);
    expect(await readdir(bare)).toEqual([]);
  });

  it("refuses to repair a project whose package.json is not valid JSON", async () => {
    await writeFile(consumerPkg(), "{not json");

    const { json, find } = await doctor(["--fix"]);
    expect(find("Postinstall restore")).toMatchObject({
      status: "fail",
      fixable: false,
      fixed: false,
      unfixableReason: expect.stringContaining("valid JSON"),
    });
    expect(json.failureCount).toBeGreaterThan(0);
    expect(await readFile(consumerPkg(), "utf-8")).toBe("{not json");
    expect(await exists(join(sb.consumer, ".knarr"))).toBe(false);
    expect(await exists(join(sb.consumer, ".gitignore"))).toBe(false);
  });

  it("counts only the warnings --fix left unresolved", async () => {
    const { json } = await doctor(["--fix"]);
    const stillWarning = json.results.filter((c: Check) => c.status === "warn" && !c.fixed);
    expect(json.warningCount).toBe(stillWarning.length);
    expect(json.fixedCount).toBe(3);
    expect(json.results.filter((c: Check) => c.name === "Consumer state")).toHaveLength(1);
  });

  it("marks a Vite config it cannot rewrite as unfixable", async () => {
    const config = join(sb.consumer, "vite.config.ts");
    await writeFile(config, "export default function () {\n  return {};\n}\n");

    const { find } = await doctor(["--fix"]);
    expect(find("Vite integration")).toMatchObject({
      status: "warn",
      fixable: false,
      fixed: false,
      unfixableReason: expect.stringContaining("too complex"),
    });
    expect(await readFile(config, "utf-8")).not.toContain("knarr");
  });

  it("records a fix that throws on its own check and still prints the document", async () => {
    await mkdir(join(sb.consumer, ".gitignore"));

    const { json, find } = await doctor(["--fix"]);
    expect(find(".gitignore")).toMatchObject({ status: "fail", fixable: false, fixed: false });
    expect(find(".gitignore").unfixableReason).toBeTruthy();
    expect(json.fixedCount).toBeGreaterThan(0);
    expect(json.failureCount).toBe(1);
  });

  it("prints results, fixes, and a summary for humans", async () => {
    await writeFile(join(sb.home, "consumers.json"), "{not json");
    const fixed = await runCli(doctorCommand, ["--fix"], { cwd: sb.consumer, flags: [] });
    expect(fixed.stdout).toContain("Running Knarr diagnostics with safe fixes");
    expect(fixed.stdout).toMatch(/WARN.*\.gitignore/);
    expect(fixed.stdout).toContain("FIX");
    expect(fixed.stdout).toContain("Applied 3 fix(es)");
    expect(fixed.stdout).toMatch(/!.*/);
    expect(fixed.stderr).toContain("1 issue(s) found that need attention");

    await writeFile(join(sb.home, "consumers.json"), "{}");
    const warned = await runCli(doctorCommand, [], { cwd: sb.consumer, flags: [] });
    expect(warned.stdout).toContain("Running Knarr diagnostics...");
    expect(warned.stderr).toContain("warning(s), but no critical issues");
  });
});
