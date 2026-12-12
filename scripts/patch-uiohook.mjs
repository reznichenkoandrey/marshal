// Applies patches/uiohook-napi-hook-enable-deadlock.patch to the installed
// uiohook-napi source (#564, #504). electron-builder compiles uiohook-napi from
// source (its prebuilds are not named the way @electron/rebuild looks for), so
// the patched C code is what ends up in the packaged app.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PATCHED_VERSION = "1.5.5";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const moduleDir = join(root, "node_modules", "uiohook-napi");
const patchFile = join(root, "patches", "uiohook-napi-hook-enable-deadlock.patch");

if (!existsSync(join(moduleDir, "package.json"))) {
  console.log("[patch-uiohook] uiohook-napi is not installed, nothing to patch");
  process.exit(0);
}

const { version } = JSON.parse(readFileSync(join(moduleDir, "package.json"), "utf8"));
if (version !== PATCHED_VERSION) {
  console.error(
    `[patch-uiohook] uiohook-napi ${version} is installed, the patch is for ${PATCHED_VERSION}. ` +
      "Check whether the new release fixes the hook_enable() deadlock, then drop or rebase the patch.",
  );
  process.exit(1);
}

const patch = (args) =>
  spawnSync("patch", ["-p1", "-f", "-s", "-d", moduleDir, ...args], {
    input: readFileSync(patchFile),
    encoding: "utf8",
  });

if (patch(["-R", "--dry-run"]).status === 0) {
  console.log("[patch-uiohook] hook_enable() deadlock patch already applied");
  process.exit(0);
}

const applied = patch(["-N"]);
if (applied.status !== 0) {
  console.error(`[patch-uiohook] patch failed:\n${applied.stdout}${applied.stderr}`);
  process.exit(1);
}

// A binary built from the unpatched source must not survive: @electron/rebuild
// skips modules whose build/Release already matches the Electron ABI.
rmSync(join(moduleDir, "build"), { recursive: true, force: true });
console.log("[patch-uiohook] hook_enable() deadlock patch applied");
