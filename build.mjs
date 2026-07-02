import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const outdir = "dist";

// ORT loads its wasm from a CDN by default; MV3 forbids remote code, so the
// binaries must ship inside the extension and be served from dist/ort/.
function findOrtDist() {
  const require = createRequire(
    path.resolve("node_modules/@huggingface/transformers/package.json")
  );
  try {
    return path.join(
      path.dirname(require.resolve("onnxruntime-web/package.json")),
      "dist"
    );
  } catch {
    const pnpmDir = path.resolve("node_modules/.pnpm");
    const entry = readdirSync(pnpmDir).find((name) =>
      name.startsWith("onnxruntime-web@")
    );
    if (!entry) {
      throw new Error("onnxruntime-web not found; run pnpm install");
    }
    return path.join(pnpmDir, entry, "node_modules/onnxruntime-web/dist");
  }
}

function copyStatic() {
  mkdirSync(path.join(outdir, "ort"), { recursive: true });
  cpSync("public", outdir, { recursive: true });

  // Copy every ORT wasm loader + binary. Which variant transformers.js
  // requests (plain, jsep, asyncify, jspi) depends on device and ORT version,
  // so a hardcoded subset silently 404s at runtime — ship them all and let
  // the runtime pick. Missing binaries => model never loads => every send is
  // blocked under the fail-closed default, so this must fail the build loud.
  const ortDist = findOrtDist();
  const ortFiles = readdirSync(ortDist).filter(
    (name) =>
      name.startsWith("ort-wasm") &&
      (name.endsWith(".wasm") || name.endsWith(".mjs"))
  );
  if (ortFiles.length === 0) {
    throw new Error(
      `No ORT wasm assets found in ${ortDist}; the model cannot load. Check onnxruntime-web is installed.`
    );
  }
  for (const file of ortFiles) {
    cpSync(path.join(ortDist, file), path.join(outdir, "ort", file));
  }
}

const shared = {
  bundle: true,
  platform: "browser",
  target: "chrome121",
  outdir,
  logLevel: "info",
  sourcemap: watch ? "inline" : false,
  legalComments: "none",
};

// Content/background/popup scripts must be classic scripts (IIFE); the
// offscreen page is a <script type="module"> so transformers.js keeps
// import.meta semantics for locating its wasm loader.
const iifeConfig = {
  ...shared,
  format: "iife",
  entryPoints: [
    { in: "src/background.ts", out: "background" },
    { in: "src/content/content.ts", out: "content" },
    { in: "src/content/page.ts", out: "page" },
    { in: "src/popup/popup.ts", out: "popup" },
  ],
};

const esmConfig = {
  ...shared,
  format: "esm",
  entryPoints: [{ in: "src/offscreen/offscreen.ts", out: "offscreen" }],
};

copyStatic();

if (watch) {
  const contexts = await Promise.all([context(iifeConfig), context(esmConfig)]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  process.stdout.write("watching for changes…\n");
} else {
  await Promise.all([build(iifeConfig), build(esmConfig)]);
}
