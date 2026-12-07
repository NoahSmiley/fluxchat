// @vitest-environment node
// The webviews' Content Security Policy (src-tauri/tauri.conf.json; docs/ARCHITECTURE.md, "Content
// Security Policy"): on in release and in development, allowing what the app loads and no more, and
// the Spotify SDK's frame's own policy (src-tauri/src/spotify.rs). Both were proven against a
// production build in Chrome and WebKit; this keeps them in step with the code.
import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";
import { emojiImageUrl } from "@/lib/emoji.js";
import { SDK_URL } from "../../../src-tauri/spotify/player.js";

type Policy = Record<string, string | string[]>;
const root = resolve(__dirname, "../../..");
const { csp, devCsp } = (JSON.parse(readFileSync(`${root}/src-tauri/tauri.conf.json`, "utf8")) as {
  app: { security: { csp: Policy | null; devCsp: Policy | null } };
}).app.security;
const sources = (policy: Policy | null, directive: string) => [policy?.[directive] ?? []].flat();

/** The release server (.env.production), over https and wss. */
const server = new URL(/VITE_SERVER_URL=(\S+)/.exec(readFileSync(`${root}/.env.production`, "utf8"))![1]).origin;
const gateway = server.replace(/^https:/, "wss:");
/** The hosts the embed players may frame (src/components/chat/embeds/layout.ts, PLAYER_HOSTS). */
const playerHosts = [...readFileSync(`${root}/src/components/chat/embeds/layout.ts`, "utf8")
  .split("const PLAYER_HOSTS")[1].split("= {")[1].split("};")[0].matchAll(/"([a-z0-9.-]+)"/g)].map((m) => `https://${m[1]}`);
/** The Spotify Web Playback SDK, which runs only in its own frame (src-tauri/spotify/player.js). */
const spotifySdk = new URL(SDK_URL).origin;
/** That frame's origin: the scheme the client asks the shell for, on macOS and Linux and on Windows. */
const FRAME_SCHEME = /const FRAME_SCHEME = "([^"]+)";/.exec(readFileSync(`${root}/src/stores/spotify/frame.ts`, "utf8"))![1];
const spotifyFrame = [`${FRAME_SCHEME}:`, `http://${FRAME_SCHEME}.localhost`];
/** The shell's side of the frame: its scheme and the frame's own policy. */
const shell = readFileSync(`${root}/src-tauri/src/spotify.rs`, "utf8");
const frameScheme = /pub const SCHEME: &str = "([^"]+)";/.exec(shell)![1];
const framePolicy = Object.fromEntries(
  /const POLICY: &str = "([^"]+)";/.exec(shell)![1].replace(/\\\r?\n\s*/g, "").split(";")
    .map((directive) => directive.trim().split(/\s+/))
    .map(([name, ...values]) => [name, values]),
) as Record<string, string[]>;

describe("the Content Security Policy", () => {
  it("is on, for release and for development", () => {
    expect(csp).not.toBeNull();
    expect(devCsp).not.toBeNull();
    expect(sources(csp, "default-src")).toEqual(["'self'"]);
    expect(sources(csp, "object-src")).toEqual(["'none'"]);
  });

  it("runs only the app's own scripts: WebAssembly, but no eval, inline or remote script in release", () => {
    expect(sources(csp, "script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    // Development adds only the React refresh preamble's inline script.
    expect(sources(devCsp, "script-src")).toEqual(["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"]);
  });

  it("frames exactly the players the app embeds and the Spotify SDK's frame, never the SDK itself", () => {
    expect(playerHosts.length).toBeGreaterThan(3);
    expect(frameScheme).toBe(FRAME_SCHEME);
    for (const policy of [csp, devCsp]) {
      expect(new Set(sources(policy, "frame-src"))).toEqual(new Set([...spotifyFrame, ...playerHosts]));
      expect(JSON.stringify(policy)).not.toContain(new URL(spotifySdk).host);
    }
  });

  it("gives the Spotify SDK's frame a policy of its own: the SDK's script and player, no connections", () => {
    expect(framePolicy["default-src"]).toEqual(["'none'"]);
    expect(framePolicy["script-src"]).toEqual(["'self'", spotifySdk]);
    expect(framePolicy["frame-src"]).toEqual([spotifySdk]);
    // Neither Tauri's IPC (ipc:, http://ipc.localhost) nor the server: nothing at all.
    expect(framePolicy["connect-src"]).toEqual(["'none'"]);
    expect(framePolicy["worker-src"]).toEqual(["'none'"]);
    expect(framePolicy["form-action"]).toEqual(["'none'"]);
    expect(framePolicy["base-uri"]).toEqual(["'none'"]);
    expect(Object.keys(framePolicy).sort()).toEqual(
      ["base-uri", "connect-src", "default-src", "form-action", "frame-src", "script-src", "worker-src"],
    );
  });

  it("loads images and media from the server, emoji from the app itself, and Spotify's and YouTube's artwork", () => {
    // The emoji images ship with the app (public/emoji): 'self' covers them, and no emoji host is
    // allowed, in release or in development.
    const app = "http://app.test";
    expect(new URL(emojiImageUrl("1f600"), app).origin).toBe(app);
    const artwork = ["https://i.scdn.co", "https://i.ytimg.com"];
    expect(new Set(sources(csp, "img-src"))).toEqual(new Set(["'self'", "data:", "blob:", server, ...artwork]));
    expect(new Set(sources(devCsp, "img-src"))).toEqual(
      new Set(["'self'", "data:", "blob:", "http://localhost:3001", "http://127.0.0.1:3001", ...artwork]),
    );
    expect(sources(csp, "media-src")).toEqual(expect.arrayContaining(["'self'", "blob:", server]));
  });

  it("connects to the server and its gateway (LiveKit is on the same name), Tauri's IPC and Spotify's API", () => {
    expect(new Set(sources(csp, "connect-src"))).toEqual(new Set(["'self'", "ipc:", "http://ipc.localhost", server, gateway, "https://api.spotify.com"]));
  });

  it("is sent by the dev server in development, which Tauri can't do with devUrl, with the ports in use", async () => {
    const { default: config } = await import("../../../vite.config.js");
    const header = (config as { server: { headers: Record<string, string> } }).server.headers["Content-Security-Policy"];
    for (const [directive, value] of Object.entries(devCsp!)) {
      expect(header).toContain(`${directive} ${[value].flat()[0]}`);
    }
    expect(header).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
    const api = process.env.VITE_API_PORT || process.env.API_PORT || "3001";
    expect(header).toContain(`ws://127.0.0.1:${api}`);
  });
});
