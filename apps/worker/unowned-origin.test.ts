import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const appsDir = join(repoRoot, "apps");

// Built from parts so this file never matches its own scan
const UNOWNED_HOST = ["rasalytics", "pages", "dev"].join(".");

const SKIP_DIRS = new Set(["node_modules", ".wrangler", "dist", "coverage"]);
const BINARY_EXTENSIONS = new Set([".png", ".ico", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ttf"]);

function textFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...textFiles(path));
      continue;
    }
    if (!entry.isFile()) continue;
    const dot = entry.name.lastIndexOf(".");
    const ext = dot > 0 ? entry.name.slice(dot).toLowerCase() : "";
    if (BINARY_EXTENSIONS.has(ext)) continue;
    files.push(path);
  }
  return files;
}

test("the scan covers extensionless config such as the Pages _headers file", () => {
  const scanned = textFiles(appsDir).map((path) => relative(repoRoot, path));
  expect(scanned).toContain(join("apps", "web", "public", "_headers"));
  expect(scanned).toContain(join("apps", "web", "public", "index.html"));
});

test("no file under apps names the unowned Pages host", () => {
  const offenders = textFiles(appsDir)
    .filter((path) => {
      const content = readFileSync(path);
      return !content.includes(0) && content.toString("utf-8").includes(UNOWNED_HOST);
    })
    .map((path) => relative(repoRoot, path));
  expect(offenders).toEqual([]);
});
