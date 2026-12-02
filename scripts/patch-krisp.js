// Patches @livekit/krisp-noise-filter (the ESM build Vite bundles) for Flux's webviews. Runs on
// postinstall; each patch is idempotent and reports whether it applied, was already applied, or no
// longer matches the installed SDK.
//
// 1. isSupported() rejects Safari below a version, and WKWebView (Tauri on macOS) reports none, so
//    Krisp refused to start in a webview that supports everything it needs.
// 2. Model files are fetched with cache: "force-cache", which can keep serving a corrupt or stale
//    .kef model; "no-cache" makes the browser revalidate.
// 3. The SharedArrayBuffer path zero-initializes the shared state, whose slot 1 is the suppression
//    level the worker reads every frame, so Krisp reported ACTIVE while passing audio through
//    untouched. Start the level at 100. This path only runs when the page is cross-origin
//    isolated (COOP + COEP); Flux currently sends COOP only, so the SDK passes messages instead.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PATCHED_VERSION = "0.4.1";

const PATCHES = [
  {
    name: "isSupported() Safari version gate",
    find: /static isSupported\(\)\s*\{\s*if\s*\(\(0,\s*o\.isSafari\)\(\)\)[\s\S]*?else\s*return\s*!0;\s*\}/g,
    replace: "static isSupported(){return!0}",
    isApplied: (code) => code.includes("static isSupported(){return!0}"),
  },
  {
    name: "force-cache model fetches",
    find: /cache:\s*["']force-cache["']/g,
    replace: 'cache: "no-cache"',
    isApplied: (code) => code.includes('cache: "no-cache"'),
  },
  {
    name: "SharedArrayBuffer suppression level",
    find: /atomicState:\s*new Int32Array\(new (\w+)\.SharedArrayBuffer\(Object\.keys\((\w+)\.STATE\)\.length\s*\*\s*Int32Array\.BYTES_PER_ELEMENT\)\)/g,
    replace: (_, scope, constants) =>
      `atomicState: (function(){var _s=new Int32Array(new ${scope}.SharedArrayBuffer(` +
      `Object.keys(${constants}.STATE).length*Int32Array.BYTES_PER_ELEMENT));_s[1]=100;return _s})()`,
    isApplied: (code) => code.includes("_s[1]=100"),
  },
];

const log = (message) => console.log(`[patch-krisp] ${message}`);
const packageDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "node_modules/@livekit/krisp-noise-filter",
);
const bundlePath = join(packageDir, "dist/index.js");

let code;
let version;
try {
  code = readFileSync(bundlePath, "utf8");
  version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
} catch (error) {
  log(`skipped: cannot read the SDK (${error.message})`);
  process.exit(0);
}

if (version !== PATCHED_VERSION) {
  log(`patches target ${PATCHED_VERSION} but ${version} is installed; check they still apply`);
}

let changed = false;
for (const patch of PATCHES) {
  const matches = code.match(patch.find)?.length ?? 0;
  if (matches > 0) {
    code = code.replace(patch.find, patch.replace);
    changed = true;
    log(`${patch.name}: applied (${matches}x)`);
  } else if (patch.isApplied(code)) {
    log(`${patch.name}: already applied`);
  } else {
    log(`WARNING ${patch.name}: pattern not found in ${version}; review scripts/patch-krisp.js`);
  }
}

if (changed) writeFileSync(bundlePath, code);
