/**
 * Cut a Chrome Web Store release: bump the version, rebuild dist/, and zip it.
 *
 *   node scripts/release.mjs          # bump the patch version, then build + zip
 *   node scripts/release.mjs 2.3.1    # set the version explicitly, then build + zip
 *
 * Produces dist.zip with the extension files at its root (manifest.json at the
 * top level), which is what the Web Store upload expects. Run via `pnpm run release`.
 */
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // scripts/
const repoRoot = resolve(here, "..");
const zipPath = resolve(repoRoot, "dist.zip");

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: repoRoot, stdio: "inherit", ...opts });

const requested = process.argv[2];

run("node", ["scripts/bump-version.mjs", ...(requested ? [requested] : [])]);
run("node", ["build.mjs"]);

rmSync(zipPath, { force: true });
// Zip from inside dist/ so paths are relative to it (manifest.json at the root).
run("zip", ["-r", zipPath, "."], { cwd: resolve(repoRoot, "dist") });

console.log(`\nReady to upload: ${zipPath}`);
