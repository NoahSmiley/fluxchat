import { defineConfig, searchForWorkspaceRoot, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { existsSync, readFileSync, realpathSync } from "fs";

const { version } = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as { version: string };

// ONNX Runtime (used by the VAD) dynamically imports its wasm loader from public/,
// and Vite's dev server refuses to transform public .mjs files. Serve them raw.
function servePublicMjs(): Plugin {
  return {
    name: "serve-public-mjs",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url && /^\/[^@].*\.mjs(\?.*)?$/.test(req.url)) {
          try {
            const content = readFileSync(resolve(__dirname, "public", req.url.split("?")[0].slice(1)));
            res.setHeader("Content-Type", "application/javascript");
            res.end(content);
            return;
          } catch {
            // Not in public/: let Vite handle it.
          }
        }
        next();
      });
    },
  };
}

// A git worktree may symlink node_modules to the main checkout's; let the dev server read files
// (the bundled Inter font, for one) through that link.
const nodeModules = resolve(__dirname, "node_modules");
const fsAllow = [searchForWorkspaceRoot(process.cwd()), ...(existsSync(nodeModules) ? [realpathSync(nodeModules)] : [])];

const apiTarget = `http://localhost:${process.env.API_PORT || "3001"}`;

export default defineConfig({
  plugins: [servePublicMjs(), react()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  assetsInclude: ["**/*.onnx"],
  optimizeDeps: {
    exclude: ["onnxruntime-web"],
    // Scan only the app's own entry. By default Vite crawls every HTML file under the project,
    // including the git worktrees in .claude/, and re-optimizes whenever one of them changes.
    entries: ["index.html"],
  },
  // Keep Tauri's CLI output visible.
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: parseInt(process.env.VITE_PORT || "1420"),
    strictPort: true,
    fs: { allow: fsAllow },
    // No Cross-Origin-Embedder-Policy: it breaks the Spotify SDK.
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
    },
    proxy: {
      "/api": apiTarget,
      "/gateway": { target: apiTarget, ws: true },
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
      input: {
        main: resolve(__dirname, "index.html"),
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
