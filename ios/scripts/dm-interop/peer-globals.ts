// What a browser and the desktop's webview give the desktop's code, for a desktop peer running in
// Node (peer.ts). Imported first, so it is all in place before any of the desktop's modules runs
// (src/stores/auth.ts asks for the session as it loads, src/lib/debug.ts writes to `window`):
// - IndexedDB: fake-indexeddb, in memory, this process's own (one computer's data);
// - localStorage: in memory, this process's own;
// - `window`, and a desktop's user agent (src/lib/dm-keys/device.ts names the platform from it);
// - fetch, as Node has it, saying which computer it is (X-Forwarded-For, PEER_ADDRESS): every peer
//   runs on this Mac, and the server counts sign-ins and the password's checks per address, as it
//   would count two real computers apart; it takes the header from a client on this machine only;
// - the call identity's WASM (src/lib/e2ee/pkg), loaded from its file as the desktop's own tests do
//   (src/lib/e2ee/wasm.ts: initSync first, after which init() is a no-op).
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { initSync } from "@/lib/e2ee/pkg/flux_e2ee.js";

class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.items.has(key) ? this.items.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value));
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  clear() {
    this.items.clear();
  }
}

const g = globalThis as Record<string, unknown>;
g.localStorage = new MemoryStorage();
g.window = globalThis;
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Flux desktop peer", language: "en-US", platform: "MacIntel" },
  configurable: true,
  writable: true,
});
if (process.env.PEER_DEBUG) (g.localStorage as MemoryStorage).setItem("flux-debug", "true");

const address = process.env.PEER_ADDRESS;
const nodeFetch = globalThis.fetch;
globalThis.fetch = (input: RequestInfo | URL, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (address) headers.set("x-forwarded-for", address);
  return nodeFetch(input, { ...init, headers });
};

initSync({ module: readFileSync(process.env.WASM_PATH!) });
