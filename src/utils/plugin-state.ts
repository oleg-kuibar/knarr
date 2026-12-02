import { existsSync, readFileSync } from "node:fs";
import { parseJson } from "./json.js";
import { parseConsumerState } from "./validators.js";
import type { ParsedConsumerState } from "./validators.js";

/** Linked package names with a value that changes whenever the package's linked build does. */
export type LinkedBuilds = ReadonlyMap<string, string>;

export type LinkedPackagesReader = (stateFile: string) => LinkedBuilds;

function parseState(content: string): ParsedConsumerState | null {
  try {
    return parseConsumerState(parseJson(content));
  } catch {
    return null;
  }
}

export function readStateContent(stateFile: string): string | null {
  try {
    return readFileSync(stateFile, "utf-8");
  } catch {
    return null;
  }
}

export function createLinkedPackagesReader(warn: (message: string) => void): LinkedPackagesReader {
  let lastTrusted: LinkedBuilds = new Map();
  let warned = false;
  let warnedDropped = "";

  const untrusted = (reason: string): LinkedBuilds => {
    if (!warned) {
      warned = true;
      warn(`${reason} Keeping the linked packages from the last good read; run \`knarr doctor\` to check it.`);
    }
    return lastTrusted;
  };

  return (stateFile) => {
    let content: string;
    try {
      content = readFileSync(stateFile, "utf-8");
    } catch {
      if (existsSync(stateFile)) return untrusted(`Cannot read ${stateFile}.`);
      lastTrusted = new Map();
      warned = false;
      return lastTrusted;
    }

    const parsed = parseState(content);
    if (!parsed) {
      return untrusted(`${stateFile} is not valid Knarr state: it is corrupt, or written by a newer Knarr.`);
    }

    const dropped = parsed.droppedLinks.map((name) => JSON.stringify(name)).join(", ");
    if (dropped !== warnedDropped) {
      warnedDropped = dropped;
      if (dropped.length > 0) {
        warn(
          `Ignoring ${dropped} in ${stateFile}: not a package name and version Knarr can resolve. ` +
          `Its other links still work; run \`knarr doctor\` to check the file.`
        );
      }
    }

    lastTrusted = new Map(
      Object.entries(parsed.state.links).map(([name, link]) => [name, `${link.contentHash} ${link.buildId ?? ""}`]),
    );
    warned = false;
    return lastTrusted;
  };
}
