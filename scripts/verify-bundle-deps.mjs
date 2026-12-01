#!/usr/bin/env node
// Refuses an app.asar whose packages cannot resolve their own dependencies (#571).
// A build from a worktree with a symlinked node_modules shipped only the direct
// dependencies, and the app hung on start with ERR_MODULE_NOT_FOUND.
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Walks every package.json in the archive and returns each required dependency
 * that Node's lookup (own node_modules, then every parent node_modules) cannot find.
 * @param {Set<string>} files archive paths, each starting with "/"
 * @param {(file: string) => Record<string, unknown>} readJson
 * @returns {{ from: string, dep: string }[]}
 */
export function findMissingDeps(files, readJson) {
  const missing = [];
  const manifests = [...files].filter(
    (file) => file === "/package.json" || /\/node_modules\/(@[^/]+\/)?[^/@][^/]*\/package\.json$/.test(file),
  );
  for (const manifest of manifests) {
    const pkg = readJson(manifest);
    const optional = new Set(Object.keys(pkg.optionalDependencies ?? {}));
    const deps = Object.keys(pkg.dependencies ?? {}).filter((dep) => !optional.has(dep));
    const dir = path.posix.dirname(manifest);
    for (const dep of deps) {
      if (!resolves(files, dir, dep)) missing.push({ from: dir === "/" ? "app" : dir.replace(/^.*\/node_modules\//, ""), dep });
    }
  }
  return missing;
}

function resolves(files, fromDir, dep) {
  for (let dir = fromDir; ; dir = path.posix.dirname(dir)) {
    if (path.posix.basename(dir) !== "node_modules" && files.has(path.posix.join(dir, "node_modules", dep, "package.json"))) {
      return true;
    }
    if (dir === "/") return false;
  }
}

async function main() {
  const archive = process.argv[2];
  if (!archive) {
    console.error("usage: verify-bundle-deps.mjs <path/to/app.asar>");
    process.exit(2);
  }
  const asar = await import("@electron/asar");
  const files = new Set(asar.listPackage(archive, { isPack: false }));
  const missing = findMissingDeps(files, (file) => JSON.parse(asar.extractFile(archive, file.slice(1)).toString("utf8")));
  if (missing.length === 0) {
    console.log("[verify] every bundled package resolves its dependencies");
    return;
  }
  const names = [...new Set(missing.map((m) => m.dep))].sort();
  console.error(`[verify] app.asar is missing ${names.length} package(s): ${names.join(", ")}`);
  for (const { from, dep } of missing.slice(0, 10)) console.error(`[verify]   ${from} → ${dep}`);
  console.error("[verify] Was it built in a worktree with a symlinked node_modules? Build in the main checkout or run `npm ci` there (#571).");
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
