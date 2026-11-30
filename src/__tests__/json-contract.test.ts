import { beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "../utils/fs.js";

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

describe("the --json contract on the built CLI", () => {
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
    expect(oneDocument(run)).toMatchObject({ removed: [], failed: ["contract-lib"] });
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
    expect(oneDocument(run)).toMatchObject({ name: "contract-lib", failedConsumers: 1 });
  });

  it("prints one aggregate document for push --all", async () => {
    const root = join(fixtures, "workspace");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "contract-ws", version: "1.0.0", private: true })
    );
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await writeLibrary(join(root, "packages", "ws-b"), "ws-b");

    const run = knarr(["push", "--all", "--json"], root);

    expect(run.status).toBe(0);
    const payload = oneDocument(run);
    expect(payload).toMatchObject({ packages: 2, pushed: 2, failed: [], skipped: [] });
    expect(payload.summaries).toHaveLength(2);
  });

  it("prints only push summaries in workspace watch mode", async () => {
    const root = join(fixtures, "workspace");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "contract-ws", version: "1.0.0", private: true })
    );
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeLibrary(join(root, "packages", "ws-a"), "ws-a");
    await writeLibrary(join(root, "packages", "ws-b"), "ws-b");

    const run = knarr(["dev", "--all", "--json", "--dry-run"], root);

    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.name)).toEqual(["ws-a", "ws-b"]);
    expect(lines.every((line) => Array.isArray(line.consumerResults))).toBe(true);
  });

  it("prints one compact line per push in watch mode", async () => {
    const lib = await writeLibrary(join(fixtures, "lib"), "contract-lib");

    const run = knarr(["dev", "--json", "--dry-run"], lib);

    expect(run.status).toBe(0);
    expect(run.stdout.trim().split("\n")).toHaveLength(1);
    expect(oneDocument(run)).toMatchObject({ name: "contract-lib", dryRun: true });
  });
});
