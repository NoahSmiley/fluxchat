import { defineConfig, searchForWorkspaceRoot, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { dirname, resolve } from "path";
import { existsSync, readFileSync, realpathSync } from "fs";
import { isE2eeWorker, patchE2eeWorker } from "./src/lib/e2ee/worker-patch";

const { version } = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as { version: string };

/**
 * livekit-client's frame encryption worker, patched as it is bundled (src/lib/e2ee/worker-patch.ts):
 * every remote frame is decrypted, whatever the server says. A version or worker the patch doesn't
 * fit fails the build. Workers are bundled with their own plugins in release builds, so this goes
 * in both lists below.
 */
function patchLivekitWorker(): Plugin {
  return {
    name: "flux-livekit-e2ee-worker",
    enforce: "pre",
    transform(code, id) {
      if (!isE2eeWorker(id)) return null;
      const pkg = resolve(dirname(id.split("?")[0]), "../package.json");
      const { version: livekit } = JSON.parse(readFileSync(pkg, "utf8")) as { version: string };
      return { code: patchE2eeWorker(code, livekit), map: null };
    },
  };
}

// A git worktree may symlink node_modules to the main checkout's; let the dev server read files
// (the bundled Inter font, for one) through that link.
const nodeModules = resolve(__dirname, "node_modules");
const fsAllow = [searchForWorkspaceRoot(process.cwd()), ...(existsSync(nodeModules) ? [realpathSync(nodeModules)] : [])];

const apiTarget = `http://localhost:${process.env.API_PORT || "3001"}`;

// The webview's Content Security Policy in development: `devCsp` in src-tauri/tauri.conf.json. With
// `devUrl`, Tauri doesn't serve the pages, so this server sends it, its ports following VITE_PORT and
// the API's (the release policy, `csp`, Tauri adds to the bundled pages itself).
type CspSources = string | string[];
const { devCsp } = (JSON.parse(readFileSync(resolve(__dirname, "src-tauri/tauri.conf.json"), "utf8")) as {
  app: { security: { devCsp: Record<string, CspSources> } };
}).app.security;
const devCspHeader = Object.entries(devCsp)
  .map(([directive, sources]) => `${directive} ${[sources].flat().join(" ")}`)
  .join("; ")
  .replace(/:1420/g, `:${process.env.VITE_PORT || "1420"}`)
  .replace(/:3001/g, `:${process.env.VITE_API_PORT || process.env.API_PORT || "3001"}`);

export default defineConfig({
  plugins: [react(), patchLivekitWorker()],
  worker: { plugins: () => [patchLivekitWorker()] },
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  optimizeDeps: {
    // Scan only the app's own entries. By default Vite crawls every HTML file under the project,
    // including the git worktrees in .claude/, and re-optimizes whenever one of them changes.
    entries: ["index.html", "splash.html"],
  },
  // Keep Tauri's CLI output visible.
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: parseInt(process.env.VITE_PORT || "1420"),
    strictPort: true,
    fs: { allow: fsAllow },
    // No Cross-Origin-Embedder-Policy: the embedded players (YouTube, Vimeo) don't send one.
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Security-Policy": devCspHeader,
    },
    proxy: {
      "/api": apiTarget,
    },
    // Worktrees under .claude/ and the Rust build output are not part of this app; watching them
    // reloads the page whenever another checkout changes.
    watch: { ignored: ["**/.claude/**", "**/target/**"] },
  },
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  build: {
    outDir: "dist",
    // Tauri renders with WebView2 (Chromium) on Windows and WebKit elsewhere.
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      // The app, and the splash a launch shows while it checks for an update (src-tauri/src/updater).
      input: {
        main: resolve(__dirname, "index.html"),
        splash: resolve(__dirname, "splash.html"),
      },
      output: {
        manualChunks: {
          livekit: ["livekit-client"],
          emoji: ["@emoji-mart/data"],
          dnd: ["@dnd-kit/core", "@dnd-kit/sortable", "@dnd-kit/utilities"],
        },
      },
    },
  },
});
