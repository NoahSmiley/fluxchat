import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../lib/crypto.js", () => ({
  loadKeyPair: vi.fn(),
  generateKeyPair: vi.fn(),
  storeKeyPair: vi.fn(),
  exportPublicKey: vi.fn(),
  importPublicKey: vi.fn(),
  encrypt: vi.fn(),
  decryptMessage: vi.fn(),
  deriveDMKey: vi.fn(),
}));

vi.mock("../../lib/api/index.js", () => ({
  setPublicKey: vi.fn(),
  getPublicKey: vi.fn(),
  getStoredToken: vi.fn(() => null),
}));


import { useCryptoStore } from "@/stores/crypto.js";
import * as cryptoLib from "@/lib/crypto.js";
import * as api from "@/lib/api/index.js";

const mockedCrypto = vi.mocked(cryptoLib);
const mockedApi = vi.mocked(api);

describe("useCryptoStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCryptoStore.setState({
      keyPair: null,
      dmKeys: {},
      initialized: false,
    });
  });

  it("initial state has no keys", () => {
    const state = useCryptoStore.getState();
    expect(state.keyPair).toBeNull();
    expect(state.dmKeys).toEqual({});
    expect(state.initialized).toBe(false);
  });

  it("initialize loads existing keypair", async () => {
    const mockKeyPair = {
      publicKey: {} as CryptoKey,
      privateKey: {} as CryptoKey,
    };
    mockedCrypto.loadKeyPair.mockResolvedValue(mockKeyPair);
    mockedCrypto.exportPublicKey.mockResolvedValue("base64pubkey");
    mockedApi.setPublicKey.mockResolvedValue(undefined);

    await useCryptoStore.getState().initialize();

    expect(mockedCrypto.loadKeyPair).toHaveBeenCalled();
    expect(mockedCrypto.generateKeyPair).not.toHaveBeenCalled();
    expect(useCryptoStore.getState().keyPair).toBe(mockKeyPair);
    expect(useCryptoStore.getState().initialized).toBe(true);
  });

  it("initialize generates new keypair when none exists", async () => {
    const mockKeyPair = {
      publicKey: {} as CryptoKey,
      privateKey: {} as CryptoKey,
    };
    mockedCrypto.loadKeyPair.mockResolvedValue(null);
    mockedCrypto.generateKeyPair.mockResolvedValue(mockKeyPair);
    mockedCrypto.storeKeyPair.mockResolvedValue(undefined);
    mockedCrypto.exportPublicKey.mockResolvedValue("base64pubkey");
    mockedApi.setPublicKey.mockResolvedValue(undefined);

    await useCryptoStore.getState().initialize();

    expect(mockedCrypto.generateKeyPair).toHaveBeenCalled();
    expect(mockedCrypto.storeKeyPair).toHaveBeenCalledWith(mockKeyPair);
    expect(useCryptoStore.getState().keyPair).toBe(mockKeyPair);
  });

  it("initialize uploads public key", async () => {
    const mockKeyPair = {
      publicKey: {} as CryptoKey,
      privateKey: {} as CryptoKey,
    };
    mockedCrypto.loadKeyPair.mockResolvedValue(mockKeyPair);
    mockedCrypto.exportPublicKey.mockResolvedValue("base64pubkey");
    mockedApi.setPublicKey.mockResolvedValue(undefined);

    await useCryptoStore.getState().initialize();

    expect(mockedApi.setPublicKey).toHaveBeenCalledWith("base64pubkey");
  });
});
