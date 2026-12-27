// @vitest-environment node
// The webviews' Content Security Policy (src-tauri/tauri.conf.json; docs/ARCHITECTURE.md, "Content
// Security Policy"): on in release and in development, allowing what the app loads and no more. It was
// proven against a production build in Chrome and WebKit; this keeps it in step with the code.
import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";
import { emojiImageUrl } from "@/lib/emoji.js";
import { VOICE_HOSTS } from "@/lib/voiceHosts.js";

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

  it("frames exactly the players the app embeds", () => {
    expect(playerHosts.length).toBeGreaterThan(3);
    for (const policy of [csp, devCsp]) {
      expect(new Set(sources(policy, "frame-src"))).toEqual(new Set(playerHosts));
    }
  });

  it("loads images and media from the servers, emoji from the app itself, and YouTube's thumbnails", () => {
    // The emoji images ship with the app (public/emoji): 'self' covers them, and no emoji host is
    // allowed, in release or in development.
    const app = "http://app.test";
    expect(new URL(emojiImageUrl("1f600"), app).origin).toBe(app);
    // Room music and its covers come from any of the servers; YouTube videos' thumbnails from YouTube.
    const servers = VOICE_HOSTS.map((host) => host.replace(/^wss:/, "https:"));
    expect(servers).toContain(server);
    const artwork = ["https://i.ytimg.com"];
    expect(new Set(sources(csp, "img-src"))).toEqual(new Set(["'self'", "data:", "blob:", ...servers, ...artwork]));
    expect(new Set(sources(devCsp, "img-src"))).toEqual(
      new Set(["'self'", "data:", "blob:", "http://localhost:3001", "http://127.0.0.1:3001", ...artwork]),
    );
    expect(new Set(sources(csp, "media-src"))).toEqual(new Set(["'self'", "blob:", ...servers]));
  });

  it("connects to the server and its gateway, the voice servers (one is on the same name) and Tauri's IPC, nothing else", () => {
    // LiveKit's client also asks over https why a connection was refused.
    const voice = VOICE_HOSTS.flatMap((host) => [host, host.replace(/^wss:/, "https:")]);
    expect(VOICE_HOSTS).toContain(gateway);
    expect(VOICE_HOSTS.every((host) => /^wss:\/\/[a-z0-9.-]+$/.test(host))).toBe(true);
    expect(new Set(sources(csp, "connect-src"))).toEqual(new Set(["'self'", "ipc:", "http://ipc.localhost", server, gateway, ...voice]));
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
