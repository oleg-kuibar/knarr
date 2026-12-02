import { beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "../utils/fs.js";
import { assertJsonKeyRule } from "./helpers/json-key-rule.js";

const CLI = resolve(__dirname, "../../dist/cli.mjs");

let knarrHome: string;
let fixtures: string;

beforeAll(async () => {
  if (!(await exists(CLI))) {
    throw new Error(
      "Knarr must be built before running the --json contract tests.\nRun: pnpm build"
    );
  }
});

beforeEach(async () => {
  knarrHome = await mkdtemp(join(tmpdir(), "KNARR-contract-home-"));
  fixtures = await mkdtemp(join(tmpdir(), "KNARR-contract-"));
});

afterEach(async () => {
  await rm(knarrHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  await rm(fixtures, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

function knarr(args: string[], cwd: string): CliRun {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      KNARR_HOME: knarrHome,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CI: "1",
    },
    encoding: "utf-8",
    timeout: 60_000,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function oneDocument(run: CliRun): Record<string, unknown> {
  const parsed: unknown = JSON.parse(run.stdout);
  expect(typeof parsed).toBe("object");
  assertJsonKeyRule(parsed, "the built CLI's --json document");
  return parsed as Record<string, unknown>;
}

async function writeLibrary(
  dir: string,
  name: string,
  scripts: Record<string, string> = {}
): Promise<string> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "dist", "index.js"), `module.exports = "${name}";\n`);
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      main: "dist/index.js",
      files: ["dist"],
      ...(Object.keys(scripts).length > 0 ? { scripts } : {}),
    })
  );
  return dir;
}

async function writeConsumer(dir: string, name: string): Promise<string> {
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  await writeFile(join(dir, "package-lock.json"), "{}\n");
  return dir;
}

async function makeNodeModulesUnusable(consumerDir: string): Promise<void> {
  await writeFile(join(consumerDir, ".pnp.cjs"), "module.exports = {};\n");
}

async function linkLibrary(): Promise<{ lib: string; app: string }> {
  const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");
  const app = await writeConsumer(join(fixtures, "app"), "contract-app");
  const added = knarr(
    ["add", "contract-lib", "--from", lib, "--skip-build", "--yes", "--json"],
    app
  );
  expect(added.status).toBe(0);
  return { lib, app };
}

async function writeWorkspace(): Promise<string> {
  const root = join(fixtures, "workspace");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "contract-ws", version: "1.0.0", private: true })
  );
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  return root;
}

function knarrWithClosedStdout(args: string[], cwd: string): Promise<CliRun> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, KNARR_HOME: knarrHome, NO_COLOR: "1", CI: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout.destroy();
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
    child.on("close", (code) => done({ status: code ?? 1, stdout: "", stderr }));
  });
}

describe("the --json contract on the built CLI", () => {
  it.each([["list"], ["doctor"]])("%s survives a reader that closes the pipe early", async (command) => {
    const { app } = await linkLibrary();

    const run = await knarrWithClosedStdout([command], app);

    expect(run.stderr).not.toContain("EPIPE");
    expect(run.stderr).not.toContain("Unhandled");
  });

  it("puts verbose logs and stacks on stderr", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");

    const ok = knarr(["publish", "--json", "--verbose"], lib);
    expect(oneDocument(ok)).toMatchObject({ name: "contract-lib" });
    expect(ok.stderr).toContain("[");

    await writeFile(join(lib, "package.json"), "{}");
    const failed = knarr(["publish", "--json", "--verbose"], lib);
    expect(failed.status).toBe(1);
    expect(failed.stdout).not.toContain("    at ");
  });

  it("keeps a lifecycle hook's stdout off the JSON document", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib", {
      preknarr: "echo HOOK",
    });

    const run = knarr(["publish", "--json"], lib);

    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("HOOK");
    expect(run.stderr).toContain("HOOK");
    expect(oneDocument(run)).toMatchObject({ name: "contract-lib", version: "1.0.0" });
  });

  it("runs a detected build under add --json and keeps its stdout off the document", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib", { build: "echo BUILD-OUT" });
    const app = await writeConsumer(join(fixtures, "app"), "contract-app");

    const run = knarr(["add", "contract-lib", "--from", lib, "--json"], app);

    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("BUILD-OUT");
    expect(run.stderr).toContain("BUILD-OUT");
    expect(oneDocument(run)).toMatchObject({ package: "contract-lib", buildRan: true, buildSkipped: false });
  });

  it("reports a failed single remove as failed and exits 1", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");
    const app = await writeConsumer(join(fixtures, "app"), "contract-app");

    const added = knarr(
      ["add", "contract-lib", "--from", lib, "--skip-build", "--yes", "--json"],
      app
    );
    expect(added.status).toBe(0);

    await makeNodeModulesUnusable(app);
    const run = knarr(["remove", "contract-lib", "--json"], app);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ removedPackages: [], failedPackages: ["contract-lib"] });
    expect(run.stderr).toContain("Failed to remove contract-lib");
  });

  it("exits 1 when a single push fails to update a consumer", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");
    const app = await writeConsumer(join(fixtures, "app"), "contract-app");

    const added = knarr(
      ["add", "contract-lib", "--from", lib, "--skip-build", "--yes", "--json"],
      app
    );
    expect(added.status).toBe(0);

    await makeNodeModulesUnusable(app);
    const run = knarr(["push", "--json"], lib);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({
      event: "push",
      name: "contract-lib",
      consumerCount: 1,
      failedConsumerCount: 1,
    });
  });

  it("prints one aggregate document for push --all", async () => {
    const root = await writeWorkspace();
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await writeLibrary(join(root, "packages", "ws-b"), "ws-b");

    const run = knarr(["push", "--all", "--json"], root);

    expect(run.status).toBe(0);
    const payload = oneDocument(run);
    expect(payload).toMatchObject({ packageCount: 2, pushed: 2, failedPackages: [], skippedPackages: [] });
    expect(payload.summaries).toHaveLength(2);
  });

  it("prints only push summaries in workspace watch mode", async () => {
    const root = await writeWorkspace();
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await writeLibrary(join(root, "packages", "ws-b"), "ws-b");

    const run = knarr(["dev", "--all", "--json", "--dry-run"], root);

    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const line of lines) assertJsonKeyRule(line, "a workspace watch-mode NDJSON line");
    expect(lines.map((line) => line.name)).toEqual(["ws-a", "ws-b"]);
    expect(lines.map((line) => line.event)).toEqual(["push", "push"]);
    expect(lines.every((line) => Array.isArray(line.consumerResults))).toBe(true);
  });

  it("prints no NDJSON line without an event when no workspace package is publishable", async () => {
    const root = await writeWorkspace();
    await mkdir(join(root, "packages", "internal"), { recursive: true });
    await writeFile(
      join(root, "packages", "internal", "package.json"),
      JSON.stringify({ name: "internal", version: "1.0.0", private: true })
    );

    const run = knarr(["dev", "--all", "--json", "--dry-run"], root);

    expect(run.stderr).toContain("No publishable workspace packages found");
    expect(run.stdout).toBe("");
  });

  it("prints one compact line per push in watch mode", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");

    const run = knarr(["dev", "--json", "--dry-run"], lib);

    expect(run.status).toBe(0);
    expect(run.stdout.trim().split("\n")).toHaveLength(1);
    expect(oneDocument(run)).toMatchObject({ event: "push", name: "contract-lib", dryRun: true });
  });

  it("exits 1 when publish -r fails a package, and skips private ones", async () => {
    const root = await writeWorkspace();
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await mkdir(join(root, "packages", "ws-broken"), { recursive: true });
    await writeFile(join(root, "packages", "ws-broken", "package.json"), JSON.stringify({ name: "ws-broken" }));
    await mkdir(join(root, "packages", "ws-app"), { recursive: true });
    await writeFile(
      join(root, "packages", "ws-app", "package.json"),
      JSON.stringify({ name: "ws-app", version: "1.0.0", private: true })
    );

    const run = knarr(["publish", "-r", "--json"], root);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ packageCount: 3, published: 1, skipped: 1, failed: 1 });
  });

  it("exits 0 when publish -r only skips private packages, versioned or not", async () => {
    const root = await writeWorkspace();
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await mkdir(join(root, "packages", "ws-app"), { recursive: true });
    await writeFile(
      join(root, "packages", "ws-app", "package.json"),
      JSON.stringify({ name: "ws-app", private: true })
    );

    const run = knarr(["publish", "-r", "--json"], root);

    expect(run.status).toBe(0);
    expect(oneDocument(run)).toMatchObject({ packageCount: 2, published: 1, skipped: 1, failed: 0 });
  });

  it("publish -r publishes a private package whose publishConfig.directory manifest is public", async () => {
    const root = await writeWorkspace();
    const dir = join(root, "packages", "ws-dist");
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist", "index.js"), "module.exports = 1;");
    await writeFile(
      join(dir, "dist", "package.json"),
      JSON.stringify({ name: "ws-dist", version: "1.0.0", main: "index.js" })
    );
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "ws-dist", version: "1.0.0", private: true, publishConfig: { directory: "dist" } })
    );

    const run = knarr(["publish", "-r", "--json"], root);

    expect(run.status).toBe(0);
    expect(oneDocument(run)).toMatchObject({ packageCount: 1, published: 1, skipped: 0, failed: 0 });
  });

  it("exits 1 when remove --all fails to remove a package", async () => {
    const { app } = await linkLibrary();

    await makeNodeModulesUnusable(app);
    const run = knarr(["remove", "--all", "--yes", "--json"], app);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ removedPackages: [], failedPackages: ["contract-lib"] });
  });

  it("exits 1 when rollback names a build that is not in history", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");
    expect(knarr(["publish", "--json"], lib).status).toBe(0);
    await writeFile(join(lib, "dist", "index.js"), "module.exports = 2;\n");
    expect(knarr(["publish", "--json"], lib).status).toBe(0);

    const run = knarr(["rollback", "--build-id", "deadbeef", "--yes", "--json"], lib);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ rolledBack: false });
    expect(run.stderr).toContain("Build deadbeef not found in history");
  });

  it("exits 1 when restore fails a package, and the postinstall hook still succeeds", async () => {
    const { app } = await linkLibrary();
    await rm(join(knarrHome, "store"), { recursive: true, force: true });

    const run = knarr(["restore", "--json"], app);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ restored: 0, failed: 1, failedPackages: ["contract-lib"] });

    const manifest = JSON.parse(await readFile(join(app, "package.json"), "utf-8")) as {
      scripts: { postinstall: string };
    };
    const hook = spawnSync(manifest.scripts.postinstall, {
      cwd: app,
      shell: true,
      env: { ...process.env, KNARR_HOME: knarrHome, NO_COLOR: "1", CI: "1" },
      encoding: "utf-8",
      timeout: 60_000,
    });

    expect(hook.status).toBe(0);
    expect(hook.stderr).toContain("Linked packages were NOT restored after this install");
  });

  it("exits 1 when check finds an error", async () => {
    const empty = join(fixtures, "empty");
    await mkdir(empty, { recursive: true });

    const run = knarr(["check", "--json"], empty);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ passed: false });
  });

  it("exits 1 from dev --all on a dependency cycle, like push --all", async () => {
    const root = await writeWorkspace();
    for (const [name, dep] of [["ws-a", "ws-b"], ["ws-b", "ws-a"]] as const) {
      const dir = join(root, "packages", name);
      await writeLibrary(dir, name);
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          main: "dist/index.js",
          files: ["dist"],
          dependencies: { [dep]: "workspace:*" },
        })
      );
    }

    const push = knarr(["push", "--all", "--json"], root);
    const dev = knarr(["dev", "--all", "--json"], root);

    expect(push.status).toBe(1);
    expect(dev.status).toBe(1);
    expect(dev.stdout).toBe("");
    for (const run of [push, dev]) {
      expect(run.stderr.split("Dependency cycle detected").length - 1).toBe(1);
      expect(run.stderr).toContain("Dependency cycle detected: ws-a → ws-b → ws-a");
    }
  });

  it("exits 1 when update finds a package missing from the store", async () => {
    const { app } = await linkLibrary();
    await rm(join(knarrHome, "store"), { recursive: true, force: true });

    const run = knarr(["update", "--json"], app);

    expect(run.status).toBe(1);
    expect(oneDocument(run)).toMatchObject({ updated: 0, missing: 1 });
  });
});
