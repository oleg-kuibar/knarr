import { defineCommand } from "citty";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput } from "../utils/output.js";
import { exitWithError } from "../utils/errors.js";
import { addPackageToConsumer } from "./add-flow.js";

export default defineCommand({
  meta: {
    name: "add",
    description: "Link a package from the Knarr store into this project",
  },
  args: {
    package: {
      type: "positional",
      description: "Package name to add",
      required: true,
    },
    from: {
      type: "string",
      description: "Path to package source (will publish first)",
    },
    build: {
      type: "string",
      description: "Build command to run before publishing --from",
    },
    "skip-build": {
      type: "boolean",
      description: "Skip build detection before publishing --from",
      default: false,
    },
    check: {
      type: "boolean",
      description: "Run pre-flight validation checks before publishing --from",
      negativeDescription: "Skip pre-flight validation checks",
      default: true,
    },
    yes: {
      type: "boolean",
      alias: "y",
      description: "Auto-accept prompts (install missing deps, etc.)",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    await addPackageToConsumer({
      packageArg: args.package,
      from: args.from,
      build: args.build,
      skipBuild: args["skip-build"],
      check: args.check,
      yes: args.yes,
      timer: new Timer(),
    }).catch(exitWithError);
  },
});
