/**
 * Bump the extension version, keeping package.json and public/manifest.json in sync.
 *
 *   node scripts/bump-version.mjs          # bump the patch version (x.y.z -> x.y.(z+1))
 *   node scripts/bump-version.mjs 2.3.1    # set the version explicitly
 *
 * The Chrome Web Store requires the manifest version to increase with every
 * upload, so bump before rebuilding and re-zipping dist/. Run via `pnpm run version:bump`.
 *
 * Edits only the "version" field in place (rather than round-tripping through
 * JSON.parse/stringify) so the rest of each file's hand-formatting is untouched.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // scripts/
const repoRoot = resolve(here, "..");
const targets = [
  resolve(repoRoot, "package.json"),
  resolve(repoRoot, "public", "manifest.json"),
];

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const VERSION_FIELD_RE = /("version"\s*:\s*")(\d+\.\d+\.\d+)(")/;

function nextPatch(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

const requested = process.argv[2];
if (requested && !SEMVER_RE.test(requested)) {
  console.error(`Invalid version "${requested}" — expected X.Y.Z (e.g. 1.1.0).`);
  process.exit(1);
}

const files = targets.map((file) => {
  const raw = readFileSync(file, "utf8");
  const match = VERSION_FIELD_RE.exec(raw);
  if (!match) {
    console.error(`No X.Y.Z "version" field found in ${relative(repoRoot, file)}.`);
    process.exit(1);
  }
  return { file, raw, current: match[2] };
});

// package.json is the source of truth for the current version.
const current = files[0].current;
const next = requested ?? nextPatch(current);

if (next === current) {
  console.error(`Version is already ${current} — nothing to do.`);
  process.exit(1);
}

for (const { file, raw, current: fileCurrent } of files) {
  const updated = raw.replace(VERSION_FIELD_RE, `$1${next}$3`);
  writeFileSync(file, updated);
  console.log(`Bumped ${relative(repoRoot, file)}: ${fileCurrent} -> ${next}`);
}
