import { describe, expect, it } from "vitest";
import type { ArgsDef, CommandDef } from "citty";
import { booleanFlag, findUsageProblem } from "../flags.js";
import addCommand from "../../commands/add.js";
import devCommand from "../../commands/dev.js";
import publishCommand from "../../commands/publish.js";
import resetCommand from "../../commands/reset.js";
import rollbackCommand from "../../commands/rollback.js";
import statusCommand from "../../commands/status.js";
import updateCommand from "../../commands/update.js";

const argsOf = (command: CommandDef<any>): ArgsDef => (command.args ?? {}) as ArgsDef;

describe("findUsageProblem", () => {
  it("accepts a command's own flags", () => {
    expect(findUsageProblem(["publish", "--recursive", "--private"], argsOf(publishCommand))).toBeNull();
  });

  it("accepts the global flags on a command that declares none", () => {
    expect(findUsageProblem(["status", "--verbose", "--dry-run", "--json"], argsOf(statusCommand))).toBeNull();
  });

  it("accepts citty negation of a boolean flag", () => {
    expect(findUsageProblem(["publish", "--no-scripts", "--no-check"], argsOf(publishCommand))).toBeNull();
    expect(findUsageProblem(["dev", "--no-cascade"], argsOf(devCommand))).toBeNull();
  });

  it("accepts short aliases and inline values", () => {
    expect(findUsageProblem(["publish", "-r"], argsOf(publishCommand))).toBeNull();
    expect(findUsageProblem(["dev", "--debounce=250"], argsOf(devCommand))).toBeNull();
    expect(findUsageProblem(["add", "pkg", "-y"], argsOf(addCommand))).toBeNull();
  });

  it("accepts the builtin help and version flags", () => {
    expect(findUsageProblem(["publish", "--help"], argsOf(publishCommand))).toBeNull();
    expect(findUsageProblem(["publish", "-h"], argsOf(publishCommand))).toBeNull();
    expect(findUsageProblem(["publish", "--version"], argsOf(publishCommand))).toBeNull();
  });

  it("treats the next token as the value of a string flag", () => {
    expect(findUsageProblem(["add", "pkg", "--from", "--odd-dir-name"], argsOf(addCommand))).toBeNull();
  });

  it("rejects a command flag placed before the command name, which citty would drop", () => {
    expect(findUsageProblem(["--no-scripts", "publish"], argsOf(publishCommand))).toMatchObject({
      flag: "--no-scripts",
    });
    expect(findUsageProblem(["--verbose", "--json", "publish", "--no-scripts"], argsOf(publishCommand))).toBeNull();
  });

  it("ignores positionals and everything after --", () => {
    expect(findUsageProblem(["publish", "./some-dir"], argsOf(publishCommand))).toBeNull();
    expect(findUsageProblem(["publish", "--", "--dryrun"], argsOf(publishCommand))).toBeNull();
  });

  it("rejects a typo and names the closest known flag", () => {
    expect(findUsageProblem(["publish", "--dryrun"], argsOf(publishCommand))).toMatchObject({
      flag: "--dryrun",
      suggestion: "--dry-run",
    });
    expect(findUsageProblem(["publish", "--recursiv"], argsOf(publishCommand))).toMatchObject({
      flag: "--recursiv",
      suggestion: "--recursive",
    });
  });

  it("rejects an unknown flag with no close match and suggests nothing", () => {
    expect(findUsageProblem(["publish", "--totally-made-up"], argsOf(publishCommand))).toMatchObject({
      flag: "--totally-made-up",
      suggestion: null,
    });
  });

  it("rejects a flag that belongs to another command", () => {
    expect(findUsageProblem(["publish", "--cascade"], argsOf(publishCommand))).toMatchObject({
      flag: "--cascade",
    });
  });

  it("rejects negation of a flag that takes a value", () => {
    expect(findUsageProblem(["add", "pkg", "--no-from"], argsOf(addCommand))).toMatchObject({
      flag: "--no-from",
    });
  });

  it.each([
    [["rollback", "--build-id="]],
    [["rollback", "--build-id", ""]],
    [["rollback", "--build-id"]],
  ])("rejects a value flag without a value in %j", (rawArgs) => {
    expect(findUsageProblem(rawArgs, argsOf(rollbackCommand))).toEqual({ kind: "missing-value", flag: "--build-id" });
  });

  it("reads an inline value up to the end, not to the next =", () => {
    expect(findUsageProblem(["add", "pkg", "--from=a=b"], argsOf(addCommand))).toBeNull();
    expect(findUsageProblem(["add", "pkg", "--from=="], argsOf(addCommand))).toBeNull();
  });

  it("rejects arguments the command does not take", () => {
    const extra = { kind: "extra-argument", argument: "b" };
    expect(findUsageProblem(["reset", "b", "--yes"], argsOf(resetCommand))).toEqual(extra);
    expect(findUsageProblem(["add", "a", "--yes", "b"], argsOf(addCommand))).toEqual(extra);
    expect(findUsageProblem(["add", "a", "--", "b"], argsOf(addCommand))).toEqual(extra);
    expect(findUsageProblem(["add", "a", "--from", "b"], argsOf(addCommand))).toBeNull();
  });

  it("rejects an empty argument, which the command would read as none", () => {
    expect(findUsageProblem(["update", ""], argsOf(updateCommand))).toEqual({ kind: "empty-argument" });
    expect(findUsageProblem(["update", "--", ""], argsOf(updateCommand))).toEqual({ kind: "empty-argument" });
  });

  it("reports the flag without its inline value", () => {
    expect(findUsageProblem(["dev", "--debounc=250"], argsOf(devCommand))).toMatchObject({
      flag: "--debounc",
      suggestion: "--debounce",
    });
  });
});

describe("booleanFlag", () => {
  it("reads every spelling findUsageProblem accepts", () => {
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
