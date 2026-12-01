import { existsSync, readFileSync } from "node:fs";
import { parseJson } from "./json.js";
import { parseConsumerState } from "./validators.js";

export type LinkedPackagesReader = (stateFile: string) => string[];

function linkedNames(content: string): string[] | null {
  try {
    const parsed = parseConsumerState(parseJson(content));
    return parsed ? Object.keys(parsed.state.links) : null;
  } catch {
    return null;
  }
}

export function createLinkedPackagesReader(warn: (message: string) => void): LinkedPackagesReader {
  let lastTrusted: string[] = [];
  let warned = false;

  const untrusted = (reason: string): string[] => {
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
      lastTrusted = [];
      warned = false;
      return lastTrusted;
    }

    const names = linkedNames(content);
    if (!names) {
      return untrusted(`${stateFile} is not valid Knarr state: it is corrupt, or written by a newer Knarr.`);
    }
    lastTrusted = names;
    warned = false;
    return names;
  };
}
