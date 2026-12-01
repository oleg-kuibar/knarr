import { readFile, readdir } from "node:fs/promises";
import { atomicWriteFile } from "./fs.js";
import { join, dirname, relative } from "node:path";
import { normalizePath } from "./paths.js";
import { scanCss, type SourceScan } from "./source-scan.js";

const IGNORED_DIRS = new Set(["node_modules", ".knarr", "dist", ".git"]);

/**
 * Find the first CSS file in a project that imports Tailwind v4.
 * Returns the absolute path or null.
 */
export async function findTailwindCss(
  projectRoot: string,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(projectRoot, { recursive: true, encoding: "utf-8" });
  } catch {
    return null;
  }

  const cssFiles = entries
    .filter((entry) => {
      if (!entry.endsWith(".css")) return false;
      // Skip ignored directories
      const parts = normalizePath(entry).split("/");
      return !parts.some((p) => IGNORED_DIRS.has(p));
    })
    .map((entry) => join(projectRoot, entry));

  for (const file of cssFiles) {
    let content: string;
    try {
      content = await readFile(file, "utf-8");
    } catch {
      continue;
    }
    if (
      content.includes('@import "tailwindcss"') ||
      content.includes("@import 'tailwindcss'")
    ) {
      return file;
    }
  }

  return null;
}

/**
 * Add a `@source` directive for a Knarr-linked package to a Tailwind v4 CSS file.
 * Idempotent — skips if the directive already exists.
 */
export async function addTailwindSource(
  cssPath: string,
  packageName: string,
  projectRoot: string,
): Promise<{ modified: boolean; error?: string }> {
  let content: string;
  try {
    content = await readFile(cssPath, "utf-8");
  } catch {
    return { modified: false, error: "could not read CSS file" };
  }

  const scan = scanCss(content);
  if (!scan.wellFormed) {
    return { modified: false, error: "unbalanced braces in the CSS file" };
  }

  const target = `node_modules/${packageName}`;
  if (sourcePaths(content, scan).some((path) => path.endsWith(target) || path.includes(`${target}/`))) {
    return { modified: false };
  }

  const sourceLine = `@source "${computeSourcePath(cssPath, packageName, projectRoot)}";`;
  const anchor = lastDirectiveEnd(content, scan);
  content =
    anchor === -1
      ? sourceLine + "\n" + content
      : content.slice(0, anchor) + "\n" + sourceLine + content.slice(anchor);

  await atomicWriteFile(cssPath, content);
  return { modified: true };
}

/** The paths of every `@source` directive that is real CSS and not inside a block. */
function sourcePaths(content: string, scan: SourceScan): string[] {
  const paths: string[] = [];
  for (const match of content.matchAll(/@source\s+["']([^"']*)["']/g)) {
    if (!scan.isCode(match.index) || scan.depthAt(match.index) !== 0) continue;
    paths.push(match[1] ?? "");
  }
  return paths;
}

/**
 * End of the last top-level `@import`, `@source` or `@plugin` statement.
 * Block directives such as `@theme { }` are skipped, so nothing is inserted
 * inside them.
 */
function lastDirectiveEnd(content: string, scan: SourceScan): number {
  let end = -1;
  for (const match of content.matchAll(/^[ \t]*@(?:import|source|plugin)\b[^\n;{}]*;/gm)) {
    if (!scan.isCode(match.index) || scan.depthAt(match.index) !== 0) continue;
    end = match.index + match[0].length;
  }
  return end;
}

/**
 * Remove a `@source` directive for a Knarr-linked package from a Tailwind v4 CSS file.
 */
export async function removeTailwindSource(
  cssPath: string,
  packageName: string,
): Promise<{ modified: boolean }> {
  let content: string;
  try {
    content = await readFile(cssPath, "utf-8");
  } catch {
    return { modified: false };
  }

  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sourceRegex = new RegExp(
    `^@source\\s+["'][^"']*node_modules/${escaped}["'];?\\s*\\n?`,
    "m",
  );

  const scan = scanCss(content);
  const match = sourceRegex.exec(content);
  if (!match || !scan.isCode(match.index) || scan.depthAt(match.index) !== 0) {
    return { modified: false };
  }

  content = content.replace(sourceRegex, "");
  await atomicWriteFile(cssPath, content);
  return { modified: true };
}

/**
 * Compute the relative path from the CSS file to the package in node_modules.
 * Always uses forward slashes.
 */
function computeSourcePath(
  cssPath: string,
  packageName: string,
  projectRoot: string,
): string {
  const cssDir = dirname(cssPath);
  const targetPath = join(projectRoot, "node_modules", packageName);
  return normalizePath(relative(cssDir, targetPath));
}
