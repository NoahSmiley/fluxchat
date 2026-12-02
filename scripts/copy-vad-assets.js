// Copies the files @ricky0123/vad-web fetches at runtime into public/, which Vite serves from the
// site root (src/lib/vadProcessor.ts points baseAssetPath and onnxWASMBasePath at "/"). Copying on
// install keeps them in step with the installed packages, so the copies are gitignored.
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

try {
  const vadManifest = createRequire(join(root, "package.json")).resolve(
    "@ricky0123/vad-web/package.json",
  );
  const vadDist = join(dirname(vadManifest), "dist");
  // Resolve the ONNX runtime the way vad-web does, in case npm nests a different version under it.
  const fromVad = createRequire(vadManifest);

  const assets = [
    join(vadDist, "vad.worklet.bundle.min.js"),
    // vad-web loads one of the two Silero models, chosen by its `model` option.
    join(vadDist, "silero_vad_legacy.onnx"),
    join(vadDist, "silero_vad_v5.onnx"),
    fromVad.resolve("onnxruntime-web/ort-wasm-simd-threaded.wasm"),
    fromVad.resolve("onnxruntime-web/ort-wasm-simd-threaded.mjs"),
  ];

  for (const source of assets) {
    copyFileSync(source, join(root, "public", basename(source)));
  }
  console.log(`[copy-vad-assets] copied ${assets.map((a) => basename(a)).join(", ")} to public/`);
} catch (error) {
  console.error(`[copy-vad-assets] ${error.message}`);
  console.error("[copy-vad-assets] voice activity detection will not work until this is fixed");
  process.exit(1);
}
