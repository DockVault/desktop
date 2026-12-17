/*
 * Builds the app: compiles src/ into built/, which is what Electron runs, the tests load and the
 * installers ship.
 *
 *   node scripts/build.mts
 *
 * built/ mirrors src/ at the same depth, so a path a module works out from its own location
 * (../../vendor, ../../build) means the same thing in both. It is emptied first, so a file renamed or
 * deleted in src/ cannot live on in the app. A type error fails the build and writes no code.
 */

import { spawnSync } from "node:child_process";
import { cpSync, rmSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const SRC = resolve(ROOT, "src");
const OUT = resolve(ROOT, "built");

// Shipped byte for byte, never compiled: the pages, and the download worker, which must stay the
// vault's own file plus one known change (test/main/utils/download-worker.test.js).
function isCopiedAsIs(file: string) {
  return extname(file) === ".html" || basename(file) === "download-sw.js";
}

rmSync(OUT, { recursive: true, force: true });

const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
// The pages first: both projects compile preload/types.ts, and main's CommonJS copy is the one to keep.
for (const project of ["src/renderer/tsconfig.json", "tsconfig.build.json"]) {
  const { status } = spawnSync(
    process.execPath,
    [tsc, "--project", resolve(ROOT, project)],
    { stdio: "inherit" },
  );
  if (status !== 0) process.exit(status ?? 1);
}

cpSync(SRC, OUT, {
  recursive: true,
  filter: (file) => statSync(file).isDirectory() || isCopiedAsIs(file),
});
