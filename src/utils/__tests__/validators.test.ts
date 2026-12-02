import { describe, it, expect } from "vitest";
import {
  isKnarrMeta,
  isRegistryRange,
  isLinkEntry,
  parseConsumerState,
  parseConsumersRegistry,
} from "../validators.js";

describe("isRegistryRange", () => {
  it.each(["1.2.3", "^1.0.0", "~1.2", ">=1.0.0 <2.0.0", "1.x || 2.x", "*", "latest", "1.0.0-beta.1+build.5", "1.0.0 - 2.0.0"])(
    "accepts %j",
    (range) => {
      expect(isRegistryRange(range)).toBe(true);
    }
  );

  it.each([
    "",
    "   ",
    ".",
    "..",
    ".hidden",
    "../lib",
    "-1.0.0",
    " 1.0.0",
    "workspace:*",
    "catalog:",
    "file:../lib",
    "link:../lib",
    "git+https://example.com/x.git",
    "github:user/repo",
    "user/repo#main",
    "npm:left-pad@1.3.0",
    "https://example.com/x.tgz",
    "1.0.0 && calc",
    '1.0.0" & calc & "',
    "%COMSPEC%",
    "!PATH!",
    "$(calc)",
    "`calc`",
    "1.0.0;calc",
    "1.0.0\ncalc",
    "1.0.0\rcalc",
    "1.0.0\u0000",
    "1.0.0 --registry=https://evil.example",
    "x".repeat(257),
  ])("rejects %j", (range) => {
    expect(isRegistryRange(range)).toBe(false);
  });
});

describe("isKnarrMeta", () => {
  it("returns true for valid meta", () => {
    expect(
      isKnarrMeta({
        contentHash: "sha256:abc123",
        publishedAt: "2024-01-01T00:00:00Z",
        sourcePath: "/some/path",
      })
    ).toBe(true);
  });

  it("returns false when fields are missing", () => {
    expect(isKnarrMeta({ contentHash: "abc" })).toBe(false);
    expect(isKnarrMeta({ contentHash: "abc", publishedAt: "now" })).toBe(false);
    expect(isKnarrMeta({ publishedAt: "now", sourcePath: "/p" })).toBe(false);
  });

  it("returns false when fields have wrong types", () => {
    expect(
      isKnarrMeta({
        contentHash: 123,
        publishedAt: "2024-01-01T00:00:00Z",
        sourcePath: "/some/path",
      })
    ).toBe(false);
    expect(
      isKnarrMeta({
        contentHash: "abc",
        publishedAt: true,
        sourcePath: "/some/path",
      })
    ).toBe(false);
  });

  it("returns false for null", () => {
    expect(isKnarrMeta(null)).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isKnarrMeta(undefined)).toBe(false);
  });
});

describe("isLinkEntry", () => {
  const validEntry = {
    version: "1.0.0",
    contentHash: "sha256:abc123",
    linkedAt: "2024-01-01T00:00:00Z",
    sourcePath: "/some/path",
    backupExists: true,
    packageManager: "pnpm",
  };

  it("returns true for a valid entry", () => {
    expect(isLinkEntry(validEntry)).toBe(true);
  });

  it("returns true for all valid packageManager values", () => {
    for (const pm of ["npm", "pnpm", "yarn", "bun"]) {
      expect(isLinkEntry({ ...validEntry, packageManager: pm })).toBe(true);
    }
  });

  it("returns false for invalid packageManager values", () => {
    expect(isLinkEntry({ ...validEntry, packageManager: "pip" })).toBe(false);
    expect(isLinkEntry({ ...validEntry, packageManager: "" })).toBe(false);
    expect(isLinkEntry({ ...validEntry, packageManager: 123 })).toBe(false);
  });

  it("returns false when fields are missing", () => {
    const { version: _, ...noVersion } = validEntry;
    expect(isLinkEntry(noVersion)).toBe(false);

    const { backupExists: __, ...noBackup } = validEntry;
    expect(isLinkEntry(noBackup)).toBe(false);
  });

  it("keeps a link whose configEdits holds a value this version does not know", () => {
    expect(isLinkEntry({ ...validEntry, configEdits: ["transpilePackages", "somethingNewer"] })).toBe(true);
    expect(isLinkEntry({ ...validEntry, configEdits: [] })).toBe(true);
    expect(isLinkEntry({ ...validEntry, configEdits: [7] })).toBe(false);
    expect(isLinkEntry({ ...validEntry, configEdits: "transpilePackages" })).toBe(false);
  });
});

describe("parseConsumerState", () => {
  it("parses valid state", () => {
    expect(
      parseConsumerState({
        version: "1",
        links: {
          "my-pkg": {
            version: "1.0.0",
            contentHash: "sha256:abc",
            linkedAt: "2024-01-01T00:00:00Z",
            sourcePath: "/path",
            backupExists: false,
            packageManager: "npm",
          },
        },
      })
    ).not.toBeNull();
  });

  it("parses valid state with empty links", () => {
    expect(parseConsumerState({ version: "1", links: {} })).not.toBeNull();
  });

  it("rejects wrong version", () => {
    expect(parseConsumerState({ version: "2", links: {} })).toBeNull();
    expect(parseConsumerState({ version: 1, links: {} })).toBeNull();
  });

  it("rejects when links contain invalid entries", () => {
    expect(
      parseConsumerState({
        version: "1",
        links: {
          "my-pkg": { version: "1.0.0" }, // incomplete LinkEntry
        },
      })
    ).toBeNull();
  });

  it("drops links whose name or version could not name a store path", () => {
    const entry = {
      version: "1.0.0",
      contentHash: "sha256:abc",
      linkedAt: "2024-01-01T00:00:00Z",
      sourcePath: "/path",
      backupExists: false,
      packageManager: "npm",
    };
    const links = JSON.parse(
      `{"__proto__":${JSON.stringify(entry)},"React":${JSON.stringify(entry)},"../escape":${JSON.stringify(entry)},"bad-version":${JSON.stringify({ ...entry, version: "not-semver" })},"my-pkg":${JSON.stringify(entry)}}`
    );

    const parsed = parseConsumerState({ version: "1", links });

    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed?.state.links ?? {})).toEqual(["my-pkg"]);
    expect(Object.getPrototypeOf(parsed?.state.links)).toBeNull();
    expect(parsed?.droppedLinks).toEqual(["__proto__", "React", "../escape", "bad-version"]);
  });
});

describe("parseConsumersRegistry", () => {
  it("parses the versioned form", () => {
    expect(
      parseConsumersRegistry({
        version: "1",
        consumers: { "my-pkg": ["/path/to/consumer-a"] },
      })
    ).toEqual({ status: "ok", registry: { "my-pkg": ["/path/to/consumer-a"] } });
  });

  it("parses the legacy flat form", () => {
    expect(
      parseConsumersRegistry({
        "my-pkg": ["/path/to/consumer-a", "/path/to/consumer-b"],
        "other-pkg": ["/path/to/consumer-c"],
      })
    ).toMatchObject({ status: "ok" });
  });

  it("parses empty registries in both forms", () => {
    expect(parseConsumersRegistry({})).toMatchObject({ status: "ok" });
    expect(parseConsumersRegistry({ version: "1", consumers: {} })).toMatchObject({ status: "ok" });
  });

  it("keeps a legacy package named like a format field", () => {
    const parsed = parseConsumersRegistry({
      version: ["/path/to/consumer-a"],
      consumers: ["/path/to/consumer-b"],
    });

    expect(parsed).toEqual({
      status: "ok",
      registry: { version: ["/path/to/consumer-a"], consumers: ["/path/to/consumer-b"] },
    });
  });

  it("builds a null-prototype registry", () => {
    const parsed = parseConsumersRegistry({ version: "1", consumers: { "my-pkg": [] } });

    expect(parsed.status === "ok" && Object.getPrototypeOf(parsed.registry)).toBeNull();
  });

  it("reports a version it does not understand", () => {
    expect(parseConsumersRegistry({ version: "2", consumers: {} })).toEqual({
      status: "unsupported-version",
      version: "2",
    });
    expect(parseConsumersRegistry({ version: "2" })).toEqual({
      status: "unsupported-version",
      version: "2",
    });
  });

  it("rejects a versioned file without a consumers object", () => {
    expect(parseConsumersRegistry({ version: "1" })).toEqual({ status: "corrupt" });
    expect(parseConsumersRegistry({ version: "1", consumers: [] })).toEqual({ status: "corrupt" });
  });

  it("rejects when arrays contain non-strings", () => {
    expect(parseConsumersRegistry({ "my-pkg": [123, 456] })).toEqual({ status: "corrupt" });
    expect(
      parseConsumersRegistry({ version: "1", consumers: { "my-pkg": [123] } })
    ).toEqual({ status: "corrupt" });
  });

  it("rejects when values are not arrays", () => {
    expect(parseConsumersRegistry({ "my-pkg": "not-an-array" })).toEqual({ status: "corrupt" });
  });

  it("rejects null and arrays", () => {
    expect(parseConsumersRegistry(null)).toEqual({ status: "corrupt" });
    expect(parseConsumersRegistry([])).toEqual({ status: "corrupt" });
  });
});
