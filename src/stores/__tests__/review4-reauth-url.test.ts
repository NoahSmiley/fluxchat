// Fourth adversarial review of the DM keys (2026-12-07, 1193b5f): the fresh Athion approval opens
// whatever address the Flux server names. FAILS while it does. Nothing here changes the code.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as api from "@/lib/api/index.js";
import { DMKeyAccount } from "@/lib/dm-keys/account.js";
import { openExternal } from "@/lib/tauri.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";

vi.mock("@/lib/tauri.js", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("@/lib/api/index.js", async (original) => ({
  ...(await original<typeof import("@/lib/api/index.js")>()),
  startReauth: vi.fn(),
  reauthenticate: vi.fn(),
}));

const initial = useCryptoStore.getState();

beforeEach(() => {
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  useCryptoStore.setState(initial, true);
  vi.spyOn(DMKeyAccount.prototype, "prepareKeyChange").mockResolvedValue("n".repeat(43));
  vi.mocked(openExternal).mockClear();
});

afterEach(() => {
  useCryptoStore.getState().closeRecovery();
  vi.restoreAllMocks();
});

describe("review 4: where the approval sends the password", () => {
  it("R4-4. a compromised Flux server names the page that asks for the Athion password, and the app opens it", async () => {
    // The dialog has just told the person that Athion asks for their password. The server answers
    // reauth/start with a look-alike page of its own.
    const phishing = "https://athion-login.example/auth/ide-login?code=c0de&app=flux";
    vi.mocked(api.startReauth).mockResolvedValue({ code: "c0de", expiresAt: "", loginUrl: phishing });
    vi.mocked(api.reauthenticate).mockImplementation(() => new Promise(() => {}));
    useCryptoStore.getState().openRecovery({ kind: "remove", deviceId: "d-old", deviceName: "Old laptop" });
    void useCryptoStore.getState().approve();
    await vi.waitFor(() => expect(api.startReauth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    const opened = vi.mocked(openExternal).mock.calls.map(([url]) => new URL(url).origin);
    expect(opened.filter((origin) => origin !== "https://www.athion.me")).toEqual([]);
  });
});
