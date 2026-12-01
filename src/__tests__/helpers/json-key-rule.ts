import { expect } from "vitest";

const COUNT_KEY = /[a-z]Count$/;
const PACKAGE_LIST_KEY = /[a-z]Packages$/;

export const VERB_COUNT_KEYS = [
  "copied",
  "failed",
  "missing",
  "published",
  "pushed",
  "removed",
  "restored",
  "skipped",
  "updated",
] as const;

export const UNIT_KEYS = ["elapsed", "reclaimedBytes", "size", "totalSize"] as const;

const verbKeys = new Set<string>(VERB_COUNT_KEYS);
const unitKeys = new Set<string>(UNIT_KEYS);

interface JsonProperty {
  path: string;
  key: string;
  value: unknown;
}

function* properties(value: unknown, path: string): Generator<JsonProperty> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      yield* properties(item, `${path}[${index}]`);
    }
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    yield { path: childPath, key, value: child };
    yield* properties(child, childPath);
  }
}

function isPackageNameList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function assertJsonKeyRule(document: unknown, label: string): void {
  for (const { path, key, value } of properties(document, "")) {
    const where = `${label}: "${path}"`;
    if (PACKAGE_LIST_KEY.test(key)) {
      expect(
        isPackageNameList(value),
        `${where} ends in "Packages", so it must hold an array of package names`
      ).toBe(true);
    }
    if (COUNT_KEY.test(key)) {
      expect(typeof value, `${where} ends in "Count", so it must hold a number`).toBe("number");
      continue;
    }
    if (verbKeys.has(key)) {
      expect(typeof value, `${where} is a verb key, so it must hold a count`).toBe("number");
      continue;
    }
    if (typeof value !== "number" || unitKeys.has(key)) continue;
    expect.fail(
      `${where} holds a number, so it must be named "<noun>Count". ` +
        `Only the verb keys (${VERB_COUNT_KEYS.join(", ")}) and the unit keys ` +
        `(${UNIT_KEYS.join(", ")}) hold a number under another name.`
    );
  }
}
