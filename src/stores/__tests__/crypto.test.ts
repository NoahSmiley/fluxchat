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
const pair = { publicKey: {} as CryptoKey, privateKey: {} as CryptoKey };

describe("useCryptoStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCryptoStore.setState({ keyPair: null, dmKeys: {}, initialized: false });
    mockedCrypto.exportPublicKey.mockResolvedValue("base64pubkey");
    mockedApi.setPublicKey.mockResolvedValue(undefined);
  });

  it("initialize loads the stored keypair and uploads its public key", async () => {
    mockedCrypto.loadKeyPair.mockResolvedValue(pair);
    await useCryptoStore.getState().initialize();

    expect(mockedCrypto.generateKeyPair).not.toHaveBeenCalled();
    expect(useCryptoStore.getState()).toMatchObject({ keyPair: pair, initialized: true });
    expect(mockedApi.setPublicKey).toHaveBeenCalledWith("base64pubkey");
  });

  it("initialize generates and stores a keypair when none exists", async () => {
    mockedCrypto.loadKeyPair.mockResolvedValue(null);
    mockedCrypto.generateKeyPair.mockResolvedValue(pair);
    mockedCrypto.storeKeyPair.mockResolvedValue(undefined);
    await useCryptoStore.getState().initialize();

    expect(mockedCrypto.storeKeyPair).toHaveBeenCalledWith(pair);
    expect(useCryptoStore.getState().keyPair).toBe(pair);
  });
});
