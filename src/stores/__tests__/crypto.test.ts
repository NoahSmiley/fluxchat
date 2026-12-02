import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../lib/crypto.js", () => ({
  loadKeyPair: vi.fn(),
  generateKeyPair: vi.fn(),
  storeKeyPair: vi.fn(),
  exportPublicKey: vi.fn(),
  importPublicKey: vi.fn(),
  encrypt: vi.fn(),
  decryptMessage: vi.fn(),
  generateGroupKey: vi.fn(),
  wrapGroupKey: vi.fn(),
  unwrapGroupKey: vi.fn(),
  deriveDMKey: vi.fn(),
}));

vi.mock("../../lib/api/index.js", () => ({
  setPublicKey: vi.fn(),
  getPublicKey: vi.fn(),
  getMyServerKey: vi.fn(),
  shareServerKeyWith: vi.fn(),
  getStoredToken: vi.fn(() => null),
}));

vi.mock("../../lib/ws.js", () => ({
  gateway: { send: vi.fn(), on: vi.fn(() => () => {}), connect: vi.fn() },
}));

const { chatState } = vi.hoisted(() => ({ chatState: { servers: [] as { id: string }[] } }));
vi.mock("../chat/store.js", () => ({
  useChatStore: { getState: () => chatState },
}));

import { useCryptoStore } from "@/stores/crypto.js";
import * as cryptoLib from "@/lib/crypto.js";
import * as api from "@/lib/api/index.js";
import { gateway } from "@/lib/ws.js";

const mockedCrypto = vi.mocked(cryptoLib);
const mockedApi = vi.mocked(api);
const mockedGateway = vi.mocked(gateway);

describe("useCryptoStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatState.servers = [];
    useCryptoStore.setState({
      keyPair: null,
      publicKeyBase64: null,
      serverKeys: {},
      dmKeys: {},
      initialized: false,
    });
  });

  it("initial state has null keyPair, null publicKeyBase64, empty serverKeys", () => {
    const state = useCryptoStore.getState();
    expect(state.keyPair).toBeNull();
    expect(state.publicKeyBase64).toBeNull();
    expect(state.serverKeys).toEqual({});
    expect(state.dmKeys).toEqual({});
    expect(state.initialized).toBe(false);
  });

  it("getServerKey returns null for unknown server", () => {
    const key = useCryptoStore.getState().getServerKey("unknown-server");
    expect(key).toBeNull();
  });

  it("getServerKey returns a known key", () => {
    const key = {} as CryptoKey;
    useCryptoStore.setState({ serverKeys: { "server-1": key } });

    expect(useCryptoStore.getState().getServerKey("server-1")).toBe(key);
  });

  it("requestServerKey sends WS message", () => {
    useCryptoStore.getState().requestServerKey("server-1");

    expect(mockedGateway.send).toHaveBeenCalledWith({
      type: "request_server_key",
      serverId: "server-1",
    });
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
    expect(useCryptoStore.getState().publicKeyBase64).toBe("base64pubkey");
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

  it("initialize unwraps stored server keys and requests missing ones", async () => {
    const keyPair = { publicKey: {} as CryptoKey, privateKey: {} as CryptoKey };
    const senderPub = {} as CryptoKey;
    const groupKey = {} as CryptoKey;
    chatState.servers = [{ id: "with-key" }, { id: "without-key" }];
    mockedCrypto.loadKeyPair.mockResolvedValue(keyPair);
    mockedCrypto.exportPublicKey.mockResolvedValue("base64pubkey");
    mockedApi.getMyServerKey.mockImplementation(async (serverId) =>
      serverId === "with-key" ? { encryptedKey: "wrapped", senderId: "sender" } : null);
    mockedApi.getPublicKey.mockResolvedValue({ publicKey: "sender-pub-b64" });
    mockedCrypto.importPublicKey.mockResolvedValue(senderPub);
    mockedCrypto.unwrapGroupKey.mockResolvedValue(groupKey);

    await useCryptoStore.getState().initialize();

    expect(mockedCrypto.unwrapGroupKey).toHaveBeenCalledWith("wrapped", senderPub, keyPair.privateKey);
    expect(useCryptoStore.getState().serverKeys).toEqual({ "with-key": groupKey });
    expect(mockedGateway.send).toHaveBeenCalledWith({ type: "request_server_key", serverId: "without-key" });
  });

  it("handleKeyRequested shares a wrapped copy over WS and REST", async () => {
    const keyPair = { publicKey: {} as CryptoKey, privateKey: {} as CryptoKey };
    const groupKey = {} as CryptoKey;
    const requesterPub = {} as CryptoKey;
    useCryptoStore.setState({ keyPair, publicKeyBase64: "my-pub", serverKeys: { "server-1": groupKey } });
    mockedApi.getPublicKey.mockResolvedValue({ publicKey: "requester-pub-b64" });
    mockedApi.shareServerKeyWith.mockResolvedValue(undefined);
    mockedCrypto.importPublicKey.mockResolvedValue(requesterPub);
    mockedCrypto.wrapGroupKey.mockResolvedValue("wrapped-for-requester");

    await useCryptoStore.getState().handleKeyRequested("server-1", "requester");

    expect(mockedCrypto.wrapGroupKey).toHaveBeenCalledWith(groupKey, requesterPub, keyPair.privateKey);
    expect(mockedGateway.send).toHaveBeenCalledWith({
      type: "share_server_key",
      serverId: "server-1",
      userId: "requester",
      encryptedKey: "wrapped-for-requester",
    });
    expect(mockedApi.shareServerKeyWith).toHaveBeenCalledWith("server-1", "requester", "wrapped-for-requester", "my-pub");
  });

  it("handleKeyRequested does nothing without our own copy of the key", async () => {
    useCryptoStore.setState({ keyPair: { publicKey: {} as CryptoKey, privateKey: {} as CryptoKey }, publicKeyBase64: "my-pub" });

    await useCryptoStore.getState().handleKeyRequested("server-1", "requester");

    expect(mockedApi.getPublicKey).not.toHaveBeenCalled();
    expect(mockedGateway.send).not.toHaveBeenCalled();
  });

  it("handleKeyShared unwraps key and stores it", async () => {
    const mockKeyPair = {
      publicKey: {} as CryptoKey,
      privateKey: {} as CryptoKey,
    };
    useCryptoStore.setState({
      keyPair: mockKeyPair,
    });

    const senderPub = {} as CryptoKey;
    const groupKey = {} as CryptoKey;
    mockedApi.getPublicKey.mockResolvedValue({ publicKey: "sender-pub-b64" });
    mockedCrypto.importPublicKey.mockResolvedValue(senderPub);
    mockedCrypto.unwrapGroupKey.mockResolvedValue(groupKey);

    await useCryptoStore
      .getState()
      .handleKeyShared("server-1", "encrypted-key-data", "sender-id");

    expect(mockedApi.getPublicKey).toHaveBeenCalledWith("sender-id");
    expect(mockedCrypto.importPublicKey).toHaveBeenCalledWith("sender-pub-b64");
    expect(mockedCrypto.unwrapGroupKey).toHaveBeenCalledWith(
      "encrypted-key-data",
      senderPub,
      mockKeyPair.privateKey,
    );
    expect(useCryptoStore.getState().serverKeys["server-1"]).toBe(groupKey);
  });
});
