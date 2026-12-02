import type { ArgsDef } from "citty";

export const GLOBAL_ARGS: ArgsDef = {
  verbose: {
    type: "boolean",
    alias: "v",
    description: "Enable verbose debug logging",
    default: false,
  },
  "dry-run": {
    type: "boolean",
    description: "Preview changes without writing files",
    default: false,
  },
  json: {
    type: "boolean",
    description: "Output machine-readable JSON",
    default: false,
  },
};

const BUILTIN_FLAGS = ["help", "h", "version"];

export type UsageProblem =
  | { kind: "unknown-flag"; flag: string; suggestion: string | null }
  | { kind: "missing-value"; flag: string }
  | { kind: "empty-argument" }
  | { kind: "extra-argument"; argument: string };

interface FlagSurface {
  accepted: Set<string>;
  takesValue: Set<string>;
  longNames: string[];
}

function camelCase(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
}

function kebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function flagSurface(commandArgs: ArgsDef): FlagSurface {
  const accepted = new Set(BUILTIN_FLAGS);
  const takesValue = new Set<string>();
  const longNames: string[] = [];

  for (const [name, def] of Object.entries({ ...GLOBAL_ARGS, ...commandArgs })) {
    if (def.type === "positional") continue;
    const alias = "alias" in def ? def.alias : undefined;
    const aliases = Array.isArray(alias) ? alias : alias ? [alias] : [];
    const wantsValue = def.type === "string" || def.type === "enum";
    for (const variant of new Set([name, camelCase(name), kebabCase(name), ...aliases])) {
      accepted.add(variant);
      if (wantsValue) takesValue.add(variant);
      else accepted.add(`no-${variant}`);
    }
    longNames.push(name);
  }

  return { accepted, takesValue, longNames };
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_unused, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min((current[j - 1] ?? 0) + 1, (previous[j] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length] ?? b.length;
}

function closestFlag(name: string, longNames: string[]): string | null {
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of longNames) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  if (best === null || bestDistance > 2 || bestDistance >= name.length) return null;
  return `--${best}`;
}

export function booleanFlag(rawArgs: string[], name: string, alias?: string): boolean {
  const names = new Set([name, camelCase(name), kebabCase(name)]);
  if (alias !== undefined) names.add(alias);

  let value = false;
  for (const token of rawArgs) {
    if (token === "--") break;
    if (!token.startsWith("-")) continue;
    const [flag = token, inlineValue] = token.split("=");
    const flagName = flag.replace(/^--?/, "");
    if (names.has(flagName)) value = inlineValue !== "false";
    else if (flagName.startsWith("no-") && names.has(flagName.slice(3))) value = false;
  }
  return value;
}

export function findUsageProblem(rawArgs: string[], commandArgs: ArgsDef): UsageProblem | null {
  const positionals: string[] = [];
  let surface = flagSurface({});
  let inCommand = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i] ?? "";
    if (token === "--") {
      positionals.push(...rawArgs.slice(i + 1));
      break;
    }
    if (token === "-" || !token.startsWith("-")) {
      if (inCommand) positionals.push(token);
      inCommand = true;
      surface = flagSurface(commandArgs);
      continue;
    }

    const { accepted, takesValue, longNames } = surface;
    const equals = token.indexOf("=");
    const flag = equals < 0 ? token : token.slice(0, equals);
    const name = flag.replace(/^--?/, "");
    if (!accepted.has(name)) {
      return { kind: "unknown-flag", flag, suggestion: closestFlag(name, longNames) };
    }
    if (!takesValue.has(name)) continue;
    const value = equals < 0 ? rawArgs[++i] : token.slice(equals + 1);
    if (!value) return { kind: "missing-value", flag };
  }

  if (positionals.includes("")) return { kind: "empty-argument" };
  const limit = Object.values(commandArgs).filter((def) => def.type === "positional").length;
  const argument = positionals[limit];
  return argument === undefined ? null : { kind: "extra-argument", argument };
}
