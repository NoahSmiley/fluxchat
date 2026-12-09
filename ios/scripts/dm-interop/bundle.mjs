// Bundles the desktop's own TypeScript (src/) for Node with esbuild, as the DM interop scripts run
// it: dm-vectors.mjs (the formats), fake-athion.mjs (the password's derivation) and the desktop
// peers (peer.ts, the real stores). `@/` is the repo's src/, as in Vite and vitest. What only Vite
// gives is given here: `?raw` imports are the file's text, and `import.meta.env.*` is defined by the
// caller. `stubs` puts a file of ours in place of one import path (what Tauri gives); `expose`
// exports a module's own unexported names (as `__name`) from the bundle, without touching src/.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repo = join(here, "../../..");
export const src = join(repo, "src");
export const nodeModules = process.env.FLUX_NODE_MODULES ?? join(repo, "node_modules");

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Bundles `entry` (a file) or `contents` (TypeScript resolved from src/) into `outfile`, an ES
 * module for Node. `define` maps expressions (`import.meta.env.VITE_SERVER_URL`) to JSON text.
 */
export async function bundle({ entry, contents, outfile, define = {}, stubs = {}, expose = {} }) {
  const require = createRequire(join(nodeModules, "noop.js"));
  const esbuild = require("esbuild");
  const desktop = {
    name: "desktop",
    setup(build) {
      build.onResolve({ filter: /\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.slice(0, -"?raw".length)), namespace: "raw" }));
      build.onLoad({ filter: /.*/, namespace: "raw" }, (args) => ({ contents: readFileSync(args.path, "utf8"), loader: "text" }));
      for (const [spec, file] of Object.entries(stubs)) {
        build.onResolve({ filter: new RegExp(`^${escape(spec)}$`) }, () => ({ path: file }));
      }
      const exposed = Object.fromEntries(Object.entries(expose).map(([file, names]) => [resolve(src, file), names]));
      build.onLoad({ filter: /\.ts$/ }, (args) => {
        const names = exposed[args.path];
        if (!names) return undefined;
        const tail = `\nexport { ${names.map((n) => `${n} as __${n}`).join(", ")} };\n`;
        return { contents: readFileSync(args.path, "utf8") + tail, loader: "ts" };
      });
    },
  };
  await esbuild.build({
    ...(entry ? { entryPoints: [entry] } : { stdin: { contents, resolveDir: src, sourcefile: "entry.ts", loader: "ts" } }),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile,
    // Error classes keep their names (SendHeld, ApprovalNeeded...): the harness reports them.
    keepNames: true,
    alias: { "@": src },
    nodePaths: [nodeModules],
    define: { "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", ...define },
    // CommonJS dependencies (React, under zustand) may require() Node's own modules.
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    plugins: [desktop],
    logLevel: "warning",
  });
  return outfile;
}
