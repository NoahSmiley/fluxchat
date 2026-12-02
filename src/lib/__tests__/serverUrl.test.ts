import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

function setLocation(protocol: string, host: string) {
  Object.defineProperty(window, "location", {
    value: { protocol, host, search: "" },
    writable: true,
    configurable: true,
  });
}

const loadServerUrl = () => import("@/lib/serverUrl.js");

describe("serverUrl", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("VITE_SERVER_URL", undefined);
    vi.stubEnv("DEV", true);
    setLocation("https:", "example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("API_BASE defaults to /api when VITE_SERVER_URL is unset", async () => {
    expect((await loadServerUrl()).API_BASE).toBe("/api");
  });

  it("API_BASE uses VITE_SERVER_URL when set, without trailing slashes", async () => {
    vi.stubEnv("VITE_SERVER_URL", "http://1.2.3.4:3001///");
    expect((await loadServerUrl()).API_BASE).toBe("http://1.2.3.4:3001/api");
  });

  it("getGatewayUrl connects the Tauri dev build straight to the backend", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    expect((await loadServerUrl()).getGatewayUrl()).toBe("ws://127.0.0.1:3001/gateway");
  });

  it("getGatewayUrl derives from window.location in the browser", async () => {
    expect((await loadServerUrl()).getGatewayUrl()).toBe("wss://example.com/gateway");
  });

  it("getGatewayUrl follows VITE_SERVER_URL, mapping https to wss", async () => {
    vi.stubEnv("VITE_SERVER_URL", "https://my-server.com");
    expect((await loadServerUrl()).getGatewayUrl()).toBe("wss://my-server.com/gateway");
  });

  it("getGatewayUrl follows VITE_SERVER_URL, mapping http to ws", async () => {
    vi.stubEnv("VITE_SERVER_URL", "http://1.2.3.4:3001");
    expect((await loadServerUrl()).getGatewayUrl()).toBe("ws://1.2.3.4:3001/gateway");
  });

  it("getGatewayUrl matches the page's protocol in production", async () => {
    vi.stubEnv("DEV", false);
    setLocation("https:", "secure.example.com");
    expect((await loadServerUrl()).getGatewayUrl()).toBe("wss://secure.example.com/gateway");

    vi.resetModules();
    setLocation("http:", "local.example.com");
    expect((await loadServerUrl()).getGatewayUrl()).toBe("ws://local.example.com/gateway");
  });
});
