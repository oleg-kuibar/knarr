import { describe, expect, it } from "vitest";
import type { ArgsDef, CommandDef } from "citty";
import { booleanFlag, findUnknownFlag } from "../flags.js";
import addCommand from "../../commands/add.js";
import devCommand from "../../commands/dev.js";
import publishCommand from "../../commands/publish.js";
import statusCommand from "../../commands/status.js";

const argsOf = (command: CommandDef<any>): ArgsDef => (command.args ?? {}) as ArgsDef;

describe("findUnknownFlag", () => {
  it("accepts a command's own flags", () => {
    expect(findUnknownFlag(["publish", "--recursive", "--private"], argsOf(publishCommand))).toBeNull();
  });

  it("accepts the global flags on a command that declares none", () => {
    expect(findUnknownFlag(["status", "--verbose", "--dry-run", "--json"], argsOf(statusCommand))).toBeNull();
  });

  it("accepts citty negation of a boolean flag", () => {
    expect(findUnknownFlag(["publish", "--no-scripts", "--no-check"], argsOf(publishCommand))).toBeNull();
    expect(findUnknownFlag(["dev", "--no-cascade"], argsOf(devCommand))).toBeNull();
  });

  it("accepts short aliases and inline values", () => {
    expect(findUnknownFlag(["publish", "-r"], argsOf(publishCommand))).toBeNull();
    expect(findUnknownFlag(["dev", "--debounce=250"], argsOf(devCommand))).toBeNull();
    expect(findUnknownFlag(["add", "pkg", "-y"], argsOf(addCommand))).toBeNull();
  });

  it("accepts the builtin help and version flags", () => {
    expect(findUnknownFlag(["publish", "--help"], argsOf(publishCommand))).toBeNull();
    expect(findUnknownFlag(["publish", "-h"], argsOf(publishCommand))).toBeNull();
    expect(findUnknownFlag(["publish", "--version"], argsOf(publishCommand))).toBeNull();
  });

  it("treats the next token as the value of a string flag", () => {
    expect(findUnknownFlag(["add", "pkg", "--from", "--odd-dir-name"], argsOf(addCommand))).toBeNull();
  });

  it("rejects a command flag placed before the command name, which citty would drop", () => {
    expect(findUnknownFlag(["--no-scripts", "publish"], argsOf(publishCommand))).toMatchObject({
      flag: "--no-scripts",
    });
    expect(findUnknownFlag(["--verbose", "--json", "publish", "--no-scripts"], argsOf(publishCommand))).toBeNull();
  });

  it("ignores positionals and everything after --", () => {
    expect(findUnknownFlag(["publish", "./some-dir"], argsOf(publishCommand))).toBeNull();
    expect(findUnknownFlag(["publish", "--", "--dryrun"], argsOf(publishCommand))).toBeNull();
  });

  it("rejects a typo and names the closest known flag", () => {
    expect(findUnknownFlag(["publish", "--dryrun"], argsOf(publishCommand))).toEqual({
      flag: "--dryrun",
      suggestion: "--dry-run",
    });
    expect(findUnknownFlag(["publish", "--recursiv"], argsOf(publishCommand))).toEqual({
      flag: "--recursiv",
      suggestion: "--recursive",
    });
  });

  it("rejects an unknown flag with no close match and suggests nothing", () => {
    expect(findUnknownFlag(["publish", "--totally-made-up"], argsOf(publishCommand))).toEqual({
      flag: "--totally-made-up",
      suggestion: null,
    });
  });

  it("rejects a flag that belongs to another command", () => {
    expect(findUnknownFlag(["publish", "--cascade"], argsOf(publishCommand))).toMatchObject({
      flag: "--cascade",
    });
  });

  it("rejects negation of a flag that takes a value", () => {
    expect(findUnknownFlag(["add", "pkg", "--no-from"], argsOf(addCommand))).toMatchObject({
      flag: "--no-from",
    });
  });

  it("reports the flag without its inline value", () => {
    expect(findUnknownFlag(["dev", "--debounc=250"], argsOf(devCommand))).toMatchObject({
      flag: "--debounc",
      suggestion: "--debounce",
    });
  });
});

describe("booleanFlag", () => {
  it("reads every spelling findUnknownFlag accepts", () => {
    expect(booleanFlag(["publish", "--dry-run"], "dry-run")).toBe(true);
    expect(booleanFlag(["publish", "--dryRun"], "dry-run")).toBe(true);
    expect(booleanFlag(["publish", "--dry-run=true"], "dry-run")).toBe(true);
    expect(booleanFlag(["publish", "-v"], "verbose", "v")).toBe(true);
  });

  it("is off when absent, negated or set to false", () => {
    expect(booleanFlag(["publish"], "dry-run")).toBe(false);
    expect(booleanFlag(["publish", "--no-dry-run"], "dry-run")).toBe(false);
    expect(booleanFlag(["publish", "--dry-run", "--no-dry-run"], "dry-run")).toBe(false);
    expect(booleanFlag(["publish", "--dry-run=false"], "dry-run")).toBe(false);
  });

  it("ignores a matching word that is not a flag", () => {
    expect(booleanFlag(["add", "json"], "json")).toBe(false);
    expect(booleanFlag(["publish", "--", "--dry-run"], "dry-run")).toBe(false);
  });
});
